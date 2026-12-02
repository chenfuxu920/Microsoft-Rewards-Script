import type { ElementHandle, Page, Response } from 'patchright'
import type { MicrosoftRewardsBot } from '../../../index'

/**
 * 仪表盘积分领取类
 *
 * 微软 Rewards 改版后的领取流程是「卡片 → 抽屉 → 确认」两步交互：
 *   1. 首页顶部有「可领取 N 领取」卡片，点击它 → 右侧抽屉打开（先显示"正在加载..."）
 *   2. 抽屉内出现「N 待领取 领取积分」按钮，点击它 → 积分到账
 *
 * 历史坑（别再踩）：
 *   1. **`utils.randomDelay()` 返回的是 number 不是 Promise**，写成 `await randomDelay(a, b)`
 *      等于零延迟。正确写法：`await this.bot.utils.wait(this.bot.utils.randomDelay(a, b))`。
 *   2. 选择器必须用「可领取」而不是宽松的「领取」：页面上方「可用积分 / 上个月赚取的积分: 待领取」
 *      这类展示卡片同样含"领取"二字，宽松匹配会误点。
 *   3. 旧的 Next.js Server Action 直调方案已彻底失效，`reportClaimAllPoints` 在页面 JS
 *      chunk 里已不存在，该路径整段删除。
 *   4. **2026-11-04：确认按钮不能用 `[role="dialog"] button:has-text("领取积分")` 作用域**。
 *      实测抽屉打开后 `[role="dialog"]` 与按钮是**并列**关系而不是后代关系，带作用域的选择器
 *      永远 miss；而页面内「领取积分」按钮是全局唯一的，直接按文案找即可。
 *   5. **2026-11-04：卡片查找改为轮询等待**。旧实现是固定 `2.5–4s` + 失败后 `3s` 再试一次，
 *      移动端首次渲染往往 5s 以上才挂出卡片，于是整轮被误判成"暂无可领取积分"（实测 37 次
 *      全 miss、0 次成功）。
 *   6. **2026-11-04：点击卡片会偶发不生效**（React Aria pressable），必须按"抽屉里出现可点的
 *      确认按钮"作为成功判据，最多重试 3 次，不能点一次就放弃。
 *   7. **2026-12-02：必须同时支持英文界面**。历史上 `userData.langCode` 恒为 `'en'`（index.ts 构造时
 *      写死、从没从账号读取；2026-12-02 已改为按账号赋值、缺省 `zh-hans`），那时拼出来的 URL 是
 *      `setlang=en`，微软返回**英文版仪表盘**：
 *      卡片文案是「Ready to claim N Claim」，抽屉确认按钮是「N Claim points」。
 *      旧代码只认中文「可领取」→ 生产 26 轮全部假阴性（日志 `hasClaimableText=false`，
 *      页面 head 是 "Dashboard Earn Redeem About ..."）。实测中文页面能领到 774，同一账号
 *      setlang=en 则永远 miss。
 */

export class ClaimDashboardPoints {
    private bot: MicrosoftRewardsBot
    private page: Page

    /** 可领取卡片（新版是 <button>，个别版本可能是 role=button 容器或 <a>） */
    private static readonly CARD_SELECTORS = [
        'button:has-text("可领取")',
        'button:has-text("Ready to claim")',
        '[role="button"]:has-text("可领取")',
        '[role="button"]:has-text("Ready to claim")',
        'a:has-text("可领取")',
        'a:has-text("Ready to claim")'
    ] as const

    /**
     * 抽屉内的确认按钮，文案形如「1,806 待领取 领取积分」
     *
     * ⚠️ 不要加 `[role="dialog"]` 作用域（见文件头坑 4）。
     */
    private static readonly CONFIRM_SELECTORS = ['button:has-text("领取积分")', 'button:has-text("Claim points")'] as const

    /** 卡片等待上限：移动端首次渲染慢，给足 25 秒 */
    private static readonly CARD_WAIT_MS = 25000

    /** 单次点击卡片后等待抽屉的上限 */
    private static readonly DRAWER_WAIT_MS = 8000

    /** 点击卡片的最大尝试次数 */
    private static readonly CARD_CLICK_ATTEMPTS = 3

    constructor(bot: MicrosoftRewardsBot, page: Page) {
        this.bot = bot
        this.page = page
    }

    async execute(): Promise<void> {
        const isMobile = this.bot.isMobile
        const logger = this.bot.logger
        const accountEmail = this.bot.userData.userName

        logger.info(isMobile, 'CLAIM-DASHBOARD', '开始领取仪表盘积分...')

        try {
            const response: Response | null = await this.page.goto(this.buildDashboardUrl(), {
                waitUntil: 'domcontentloaded'
            })

            if (response && response.status() >= 400) {
                logger.warn(
                    isMobile,
                    'CLAIM-DASHBOARD',
                    `仪表盘页面返回异常状态码 | status=${response.status()} | 将跳过领取`
                )
                return
            }

            logger.debug(isMobile, 'CLAIM-DASHBOARD', `仪表盘已打开 | ${this.page.url()}`)

            const oldBalance = this.bot.userData.currentPoints

            // 轮询等待卡片挂出（坑 5）
            const card = await this.waitForClaimCard(ClaimDashboardPoints.CARD_WAIT_MS)

            if (!card) {
                logger.info(
                    isMobile,
                    'CLAIM-DASHBOARD',
                    `仪表盘暂无可领取积分 | 余额=${oldBalance} | ${accountEmail} | ${await this.describePage()}`
                )
                return
            }

            const cardText = await this.readText(card)
            const claimable = this.parseClaimablePoints(cardText)

            // 卡片在「可领取 0」时依然渲染，且抽屉里的确认按钮是 disabled 的，
            // 直接跳过，避免白点一次并等满超时。
            if (claimable === 0) {
                logger.info(
                    isMobile,
                    'CLAIM-DASHBOARD',
                    `可领取积分为 0，跳过 | 余额=${oldBalance} | ${accountEmail}`
                )
                return
            }

            logger.info(isMobile, 'CLAIM-DASHBOARD', `发现可领取卡片: "${cardText}"`)

            // 点开抽屉并拿到可用的确认按钮（坑 6：允许重试）
            const confirm = await this.openDrawerAndGetConfirm(card)
            if (!confirm) {
                logger.warn(isMobile, 'CLAIM-DASHBOARD', '抽屉内未出现"领取积分"按钮，放弃本次领取')
                await this.closeDrawer()
                return
            }

            const confirmText = await this.readText(confirm)
            logger.info(isMobile, 'CLAIM-DASHBOARD', `点击领取按钮: "${confirmText}"`)

            await confirm.click({ timeout: 10000 })
            await this.bot.utils.wait(this.bot.utils.randomDelay(1500, 2500))

            await this.verifyAndRecordPoints(oldBalance)
            await this.closeDrawer()
        } catch (error) {
            logger.error(
                isMobile,
                'CLAIM-DASHBOARD',
                `仪表盘积分领取失败: ${error instanceof Error ? error.message : String(error)}`
            )
        }
    }

    /** 轮询等待可领取卡片，最长 timeoutMs */
    private async waitForClaimCard(timeoutMs: number): Promise<ElementHandle | null> {
        const deadline = Date.now() + timeoutMs

        while (Date.now() < deadline) {
            const card = await this.findClaimCard()
            if (card) return card
            await this.bot.utils.wait(500)
        }

        return null
    }

    /** 查找可领取卡片（可见才返回） */
    private async findClaimCard(): Promise<ElementHandle | null> {
        for (const selector of ClaimDashboardPoints.CARD_SELECTORS) {
            const el = await this.page.$(selector).catch(() => null)
            if (!el) continue
            const visible = await el.isVisible().catch(() => false)
            if (visible) return el
        }
        return null
    }

    /**
     * 点开抽屉并返回可用的确认按钮
     *
     * 点击卡片偶尔不生效（React Aria pressable），所以这里按"抽屉里出现 enabled 的确认按钮"
     * 作为成功判据重试；aria-expanded 只作为辅助信号，不作为唯一依据。
     */
    private async openDrawerAndGetConfirm(card: ElementHandle): Promise<ElementHandle | null> {
        const isMobile = this.bot.isMobile
        const logger = this.bot.logger

        for (let attempt = 1; attempt <= ClaimDashboardPoints.CARD_CLICK_ATTEMPTS; attempt++) {
            // 已展开（上一轮其实点开了）就不必再点
            const expanded = await card.getAttribute('aria-expanded').catch(() => null)
            if (expanded !== 'true') {
                await card.click({ timeout: 10000 }).catch(() => {})
            }

            const confirm = await this.waitForConfirmButton(ClaimDashboardPoints.DRAWER_WAIT_MS)
            if (confirm) return confirm

            if (attempt < ClaimDashboardPoints.CARD_CLICK_ATTEMPTS) {
                logger.debug(
                    isMobile,
                    'CLAIM-DASHBOARD',
                    `抽屉未出现可点的确认按钮（第 ${attempt}/${ClaimDashboardPoints.CARD_CLICK_ATTEMPTS} 次点击），重试`
                )
                await this.bot.utils.wait(this.bot.utils.randomDelay(1200, 2000))
            }
        }

        return null
    }

    /**
     * 等待抽屉里的确认按钮真正可用
     *
     * 抽屉是先挂一个"正在加载..."的骨架再渲染内容的，所以不能只看选择器命中，
     * 还必须排除加载态，否则会点到空壳。
     */
    private async waitForConfirmButton(timeoutMs: number): Promise<ElementHandle | null> {
        const deadline = Date.now() + timeoutMs

        while (Date.now() < deadline) {
            for (const selector of ClaimDashboardPoints.CONFIRM_SELECTORS) {
                const el = await this.page.$(selector).catch(() => null)
                if (!el) continue

                const visible = await el.isVisible().catch(() => false)
                if (!visible) continue

                const enabled = await el.isEnabled().catch(() => false)
                if (!enabled) continue

                const text = await this.readText(el)
                if (text.includes('正在加载') || text.toLowerCase().includes('loading')) continue

                return el
            }

            await this.bot.utils.wait(300)
        }

        return null
    }

    /** 关闭抽屉，避免影响后续步骤（打不开也不影响主流程） */
    private async closeDrawer(): Promise<void> {
        try {
            await this.page.keyboard.press('Escape').catch(() => {})
            await this.bot.utils.wait(500)

            const closeBtn = await this.page.$('[role="dialog"] button[aria-label="关闭"]').catch(() => null)
            if (closeBtn) {
                const visible = await closeBtn.isVisible().catch(() => false)
                if (visible) {
                    await closeBtn.click({ timeout: 3000 }).catch(() => {})
                    await this.bot.utils.wait(400)
                }
            }
        } catch {
            // 关闭失败不影响已完成的领取
        }
    }

    /** 找不到卡片时打一条可用于排查的页面状态 */
    private async describePage(): Promise<string> {
        try {
            const info = await this.page.evaluate(() => {
                const text = document.body ? document.body.innerText : ''
                return {
                    title: document.title,
                    path: location.pathname,
                    lang: document.documentElement.lang,
                    hasClaimableText: text.includes('可领取') || /ready to claim/i.test(text),
                    head: text.replace(/\s+/g, ' ').slice(0, 120)
                }
            })
            return `title="${info.title}" lang=${info.lang} path=${info.path} hasClaimableText=${info.hasClaimableText} head="${info.head}"`
        } catch {
            return '页面诊断不可用（page 已关闭）'
        }
    }

    /** 从卡片文案「可领取 N 领取」里解析出可领取积分数；解析不到返回 null */
    private parseClaimablePoints(text: string): number | null {
        // 中文「可领取 N 领取」/ 英文「Ready to claim N Claim」
        const match = text.match(/可领取\s*([\d,]+)/) ?? text.match(/Ready to claim\s*([\d,]+)/i)
        if (!match?.[1]) return null
        const value = Number(match[1].replace(/,/g, ''))
        return Number.isFinite(value) ? value : null
    }

    private async readText(el: ElementHandle): Promise<string> {
        return (await el.innerText().catch(() => '')).trim().replace(/\s+/g, ' ')
    }

    /**
     * 验证积分变化并更新 bot.userData
     *
     * 积分到账有延迟，因此重试 3 次、每次之间真正等待 3~5 秒。
     */
    private async verifyAndRecordPoints(oldBalance: number): Promise<void> {
        const isMobile = this.bot.isMobile
        const logger = this.bot.logger
        const accountEmail = this.bot.userData.userName

        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                const waitMs = attempt === 0 ? this.bot.utils.randomDelay(1000, 2000) : this.bot.utils.randomDelay(3000, 5000)
                await this.bot.utils.wait(waitMs)

                const newBalance = await this.bot.browser.func.getCurrentPoints()
                const gained = newBalance - oldBalance

                if (gained > 0) {
                    this.bot.userData.currentPoints = newBalance
                    this.bot.userData.gainedPoints = (this.bot.userData.gainedPoints ?? 0) + gained
                    logger.info(
                        isMobile,
                        'CLAIM-DASHBOARD',
                        `成功领取仪表盘积分 | +${gained} | ${oldBalance} → ${newBalance} | ${accountEmail}`,
                        'green'
                    )
                    return
                }

                if (attempt < 2) {
                    logger.debug(isMobile, 'CLAIM-DASHBOARD', `积分暂未到账 (尝试 ${attempt + 1}/3)，等待后重试...`)
                }
            } catch (err) {
                logger.debug(
                    isMobile,
                    'CLAIM-DASHBOARD',
                    `积分查询失败 (尝试 ${attempt + 1}/3): ${err instanceof Error ? err.message : String(err)}`
                )
            }
        }

        logger.info(
            isMobile,
            'CLAIM-DASHBOARD',
            `已点击领取但余额未变化 | 余额=${oldBalance} | ${accountEmail}`
        )
    }

    /** 构建仪表盘 URL（带区域参数） */
    private buildDashboardUrl(): string {
        const geoLocale = this.bot.userData.geoLocale ?? 'CN'
        const langCode = this.bot.userData.langCode ?? 'zh-hans'
        return `https://rewards.bing.com/dashboard?ssp=1&safesearch=moderate&setlang=${langCode}&cc=${geoLocale.toUpperCase()}&ensearch=0&PC=SANSAAND`
    }
}
