import { AsyncLocalStorage } from 'node:async_hooks'
import cluster, { Worker } from 'cluster'
import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import type { BrowserContext, Cookie, Page } from 'patchright'
import pkg from '../package.json'

import type { BrowserFingerprintWithHeaders } from 'fingerprint-generator'

import Browser from './browser/Browser'
import BrowserFunc from './browser/BrowserFunc'
import BrowserUtils from './browser/BrowserUtils'

import { IpcLog, Logger } from './logging/Logger'
import Utils from './util/Utils'
import { loadAccounts, loadConfig } from './util/Load'
import { checkNodeVersion } from './util/Validator'

import { Login } from './browser/auth/Login'
import { Workers } from './functions/Workers'
import Activities from './functions/Activities'
import { SearchManager } from './functions/SearchManager'
import { QueryCore } from './functions/QueryEngine'
import { ContinuousSearchManager } from './functions/ContinuousSearchManager'

import type { Account } from './interface/Account'
import AxiosClient from './util/Axios'
import { sendDiscord, flushDiscordQueue, resetDiscordQueue } from './logging/Discord'
import { sendNtfy, flushNtfyQueue, resetNtfyQueue } from './logging/Ntfy'
import type { DashboardData } from './interface/DashboardData'
import type { AppDashboardData } from './interface/AppDashBoardData'

interface ExecutionContext {
    isMobile: boolean
    account: Account
}

interface BrowserSession {
    context: BrowserContext
    fingerprint: BrowserFingerprintWithHeaders
}

interface AccountStats {
    email: string
    initialPoints: number
    finalPoints: number
    collectedPoints: number
    duration: number
    success: boolean
    error?: string
}

const executionContext = new AsyncLocalStorage<ExecutionContext>()

export function getCurrentContext(): ExecutionContext {
    const context = executionContext.getStore()
    if (!context) {
        return { isMobile: false, account: {} as any }
    }
    return context
}

async function flushAllWebhooks(timeoutMs = 5000): Promise<void> {
    await Promise.allSettled([flushDiscordQueue(timeoutMs), flushNtfyQueue(timeoutMs)])
    resetDiscordQueue()
    resetNtfyQueue()
}

// 异步强制清理残留浏览器进程，不阻塞进程退出
// 覆盖 patchright 不同版本可能使用的进程名（chrome-headless-shell / chromium / chrome）
// 仅在主进程调用：worker 退出时只关闭自己的 context，不能杀全局进程，否则多 worker 并发下会误杀其他 worker 的浏览器
function forceKillBrowsers(): void {
    try {
        spawn('pkill', ['-9', '-f', 'chrome-headless-shell|chromium|chrome'], {
            stdio: 'ignore',
            detached: true
        }).unref()
    } catch {}
}

const activeBrowserContexts: Set<BrowserContext> = new Set()

export function registerBrowserContext(context: BrowserContext): void {
    activeBrowserContexts.add(context)
}

export function unregisterBrowserContext(context: BrowserContext): void {
    activeBrowserContexts.delete(context)
}

async function cleanupAllBrowsers(): Promise<void> {
    const closePromises: Promise<void>[] = []
    for (const context of activeBrowserContexts) {
        closePromises.push(
            (async () => {
                try {
                    await context.close()
                } catch (err: any) {
                    console.error('Failed to close browser context:', err)
                }
                try {
                    const browser = (context as any).browser?.()
                    if (browser) {
                        await browser.close()
                    }
                } catch (err: any) {
                    console.error('Failed to close browser:', err)
                }
            })()
        )
    }
    // 给所有关闭操作 15 秒超时，避免某个 context.close() 卡住导致进程无法退出
    await Promise.race([Promise.allSettled(closePromises), new Promise<void>(resolve => setTimeout(resolve, 15000))])
    activeBrowserContexts.clear()
    // 仅主进程执行全局进程清理，worker 退出时只关闭自己的 context
    // 否则多 worker 并发下任一 worker 退出会 pkill 全局，误杀其他正在运行的 worker 的浏览器
    if (cluster.isPrimary) {
        forceKillBrowsers()
    }
}

interface UserData {
    userName: string
    geoLocale: string
    langCode: string
    initialPoints: number
    currentPoints: number
    gainedPoints: number
}

export class MicrosoftRewardsBot {
    public logger: Logger
    public config
    public utils: Utils
    public activities: Activities = new Activities(this)
    public browser: { func: BrowserFunc; utils: BrowserUtils }

    public mainMobilePage!: Page
    public mainDesktopPage!: Page

    public userData: UserData

    public rewardsVersion: 'legacy' | 'modern' = 'legacy'

    public accessToken = ''
    public requestToken = ''
    public cookies: { mobile: Cookie[]; desktop: Cookie[] }
    public fingerprint!: BrowserFingerprintWithHeaders

    private pointsCanCollect = 0

    /** 当前账号的搜索积分上限（0 = 不限），由 intensity 档位决定 */
    public activeSearchCap: { mobile: number; desktop: number } = { mobile: 0, desktop: 0 }
    /** 当前账号的强度档位名 */
    public activeIntensity: string = 'normal'

    private activeWorkers: number
    private exitedWorkers: number[]
    private browserFactory: Browser = new Browser(this)
    private accounts: Account[]
    public workers: Workers
    private login = new Login(this)
    private searchManager: SearchManager
    private queryCore: QueryCore
    private continuousSearchManager: ContinuousSearchManager

    public axios!: AxiosClient

    constructor() {
        this.userData = {
            userName: '',
            geoLocale: 'US',
            langCode: 'zh-hans',
            initialPoints: 0,
            currentPoints: 0,
            gainedPoints: 0
        }
        this.logger = new Logger(this)
        this.accounts = []
        this.cookies = { mobile: [], desktop: [] }
        this.utils = new Utils()
        this.workers = new Workers(this)
        this.searchManager = new SearchManager(this)
        this.queryCore = new QueryCore(this)
        this.continuousSearchManager = new ContinuousSearchManager(this)
        this.browser = {
            func: new BrowserFunc(this),
            utils: new BrowserUtils(this)
        }
        this.config = loadConfig()
        this.activeWorkers = this.config.clusters
        this.exitedWorkers = []
    }

    get isMobile(): boolean {
        return getCurrentContext().isMobile
    }

    async initialize(): Promise<void> {
        this.accounts = loadAccounts()
    }

    /** 解析账号的强度档位名：账号显式声明 > config.defaultIntensity > normal */
    private resolveIntensityName(account: Account): string {
        return account.intensity || this.config.defaultIntensity || 'normal'
    }

    /**
     * 应用账号强度档位：按档位覆盖搜索间隔 / 阅读间隔 / workers 开关，并设置搜索积分上限。
     * runTasks 是串行处理账号的，所以这里直接改进程内的 config 副本；调用方必须执行返回的恢复函数。
     */
    private applyIntensity(account: Account): () => void {
        const name = this.resolveIntensityName(account)
        const profile = this.config.intensityProfiles?.[name]

        this.activeIntensity = name
        this.activeSearchCap = {
            mobile: profile?.searchCap?.mobile ?? 0,
            desktop: profile?.searchCap?.desktop ?? 0
        }

        if (!profile) {
            if (name !== 'normal') {
                this.logger.warn(
                    'main',
                    'INTENSITY',
                    `未知强度档位 "${name}"（config.intensityProfiles 中未定义），按 normal 处理 | ${account.email}`
                )
            }
            return () => {}
        }

        const savedSearchDelay = this.config.searchSettings.searchDelay
        const savedReadDelay = this.config.searchSettings.readDelay
        const savedWorkers = { ...this.config.workers }

        if (profile.searchDelay) this.config.searchSettings.searchDelay = profile.searchDelay
        if (profile.readDelay) this.config.searchSettings.readDelay = profile.readDelay
        if (profile.workers) Object.assign(this.config.workers, profile.workers)

        this.logger.info(
            'main',
            'INTENSITY',
            `应用强度档位 "${name}" | ${account.email} | 搜索上限 移动端=${this.activeSearchCap.mobile} 桌面端=${this.activeSearchCap.desktop} | 搜索间隔 ${JSON.stringify(this.config.searchSettings.searchDelay)} | 每日一轮=${profile.oncePerDay === true}`
        )

        return () => {
            this.config.searchSettings.searchDelay = savedSearchDelay
            this.config.searchSettings.readDelay = savedReadDelay
            Object.assign(this.config.workers, savedWorkers)
            this.activeIntensity = 'normal'
            this.activeSearchCap = { mobile: 0, desktop: 0 }
        }
    }

    /** 低强度档位"每日最多一轮"的标记文件路径（logs/ 已挂载到宿主机） */
    private intensityMarkerPath(email: string): string {
        const now = new Date()
        const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
        return path.join(__dirname, '../logs/intensity', day, `${email}.done`)
    }

    private isDailyRunDone(email: string): boolean {
        try {
            return fs.existsSync(this.intensityMarkerPath(email))
        } catch {
            return false
        }
    }

    private markDailyRunDone(email: string): void {
        try {
            const marker = this.intensityMarkerPath(email)
            fs.mkdirSync(path.dirname(marker), { recursive: true })
            fs.writeFileSync(marker, `${new Date().toISOString()}\n`)
        } catch (error) {
            this.logger.warn(
                'main',
                'INTENSITY',
                `写入每日标记失败: ${error instanceof Error ? error.message : String(error)}`
            )
        }
    }

    async run(): Promise<void> {
        const totalAccounts = this.accounts.length
        const runStartTime = Date.now()

        this.logger.info(
            'main',
            'RUN-START',
            `启动 Microsoft Rewards 脚本 | v${pkg.version} | 账户数: ${totalAccounts} | 集群数: ${this.config.clusters}`
        )

        if (this.config.clusters > 1) {
            if (cluster.isPrimary) {
                await this.runMaster(runStartTime)
            } else {
                this.runWorker(runStartTime)
            }
        } else {
            await this.runTasks(this.accounts, runStartTime)
        }
    }

    private async runMaster(runStartTime: number): Promise<void> {
        void this.logger.info('main', 'CLUSTER-PRIMARY', `主进程已启动 | PID: ${process.pid}`)

        const rawChunks = this.utils.chunkArray(this.accounts, this.config.clusters)
        const accountChunks = rawChunks.filter(c => c && c.length > 0)
        this.activeWorkers = accountChunks.length

        const allAccountStats: AccountStats[] = []
        let hadWorkerFailure = false

        // ⚠️ 监听必须在 fork 之前挂好。
        // 错峰启动是在 fork 循环里 await 十几到几十分钟，先启动的 worker 经常在这期间就跑完了；
        // 旧实现把 cluster.on('exit') 注册在循环结束之后，这期间退出的 worker 事件直接丢弃，
        // activeWorkers 永远减不到 0，主进程空等到 run_daily.sh 的 8 小时超时被杀。
        // 2026-12-02 实证：第一个 worker 08:53:54 退出，而最后一个 fork 08:58:16 才注册监听。
        const onWorkerExit = async (worker: Worker, code?: number, signal?: string): Promise<void> => {
            const pid = worker.process?.pid
            const key = pid ?? worker.id

            if (this.exitedWorkers.includes(key)) {
                return
            }

            this.exitedWorkers.push(key)
            this.activeWorkers -= 1

            // exit 0 = good, exit 1 = crash
            const failed = (code ?? 0) !== 0 || Boolean(signal)
            if (failed) {
                hadWorkerFailure = true
            }

            this.logger.warn(
                'main',
                'CLUSTER-WORKER-EXIT',
                `工作进程 ${pid ?? '?'} 退出 | 代码: ${code ?? '无'} | 信号: ${signal ?? '无'} | 活跃工作进程: ${this.activeWorkers}`
            )

            if (this.activeWorkers <= 0) {
                const totalCollectedPoints = allAccountStats.reduce((sum, s) => sum + s.collectedPoints, 0)
                const totalInitialPoints = allAccountStats.reduce((sum, s) => sum + s.initialPoints, 0)
                const totalFinalPoints = allAccountStats.reduce((sum, s) => sum + s.finalPoints, 0)
                const totalDurationMinutes = ((Date.now() - runStartTime) / 1000 / 60).toFixed(1)

                this.logger.info(
                    'main',
                    'RUN-END',
                    `所有账户已完成 | 已处理账户: ${allAccountStats.length} | 总获得积分: +${totalCollectedPoints} | 原总积分: ${totalInitialPoints} → 新总积分: ${totalFinalPoints} | 总运行时间: ${totalDurationMinutes}分钟`,
                    'green'
                )

                await cleanupAllBrowsers()
                await flushAllWebhooks()

                process.exit(hadWorkerFailure ? 1 : 0)
            }
        }

        cluster.on('disconnect', worker => {
            const pid = worker.process?.pid
            this.logger.warn('main', 'CLUSTER-WORKER-DISCONNECT', `工作进程 ${pid ?? '?'} 已断开连接`)
        })

        for (const chunk of accountChunks) {
            const worker = cluster.fork()

            // 每个 worker 在 fork 后立刻挂 exit 监听：彻底消除「监听注册晚于 worker 退出」的丢事件窗口
            worker.on('exit', (exitCode: number, exitSignal: string) => {
                void onWorkerExit(worker, exitCode, exitSignal)
            })

            worker.send?.({ chunk, runStartTime })

            worker.on('message', (msg: { __ipcLog?: IpcLog; __stats?: AccountStats[] }) => {
                if (msg.__stats) {
                    allAccountStats.push(...msg.__stats)
                }

                const log = msg.__ipcLog
                if (log && typeof log.content === 'string') {
                    const { webhook } = this.config
                    const { content, level } = log

                    // Webhooks, for later expansion?
                    if (webhook.discord?.enabled && webhook.discord.url) {
                        sendDiscord(webhook.discord.url, content, level)
                    }
                    if (webhook.ntfy?.enabled && webhook.ntfy.url) {
                        sendNtfy(webhook.ntfy, content, level)
                    }
                }
            })

            // 集群错峰：原来的固定 5 秒会让多个账号在同一 IP 上几乎同时上线，
            // 这里改成长尾随机的分钟级间隔，既降低关联特征，也减少并发抢资源。
            if (accountChunks.indexOf(chunk) !== accountChunks.length - 1) {
                const staggerMs = this.utils.longTailDelay('14min', '32min', 0.25, 1.8)
                const staggerMinutes = (staggerMs / 1000 / 60).toFixed(1)
                void this.logger.info(
                    'main',
                    'CLUSTER-STAGGER',
                    `集群错峰：${staggerMinutes} 分钟后启动下一个工作进程 | 剩余 ${accountChunks.length - 1 - accountChunks.indexOf(chunk)} 个`
                )
                await this.utils.wait(staggerMs)
            }
        }

        // 兜底：cluster 级监听（worker 级已覆盖，靠 exitedWorkers 去重）
        cluster.on('exit', (worker, code, signal) => {
            void onWorkerExit(worker, code ?? undefined, signal ?? undefined)
        })
    }

    private runWorker(runStartTimeFromMaster?: number): void {
        void this.logger.info('main', 'CLUSTER-WORKER-START', `工作进程已生成 | PID: ${process.pid}`)

        process.on('message', async ({ chunk, runStartTime }: { chunk: Account[]; runStartTime: number }) => {
            void this.logger.info('main', 'CLUSTER-WORKER-TASK', `工作进程 ${process.pid} 收到 ${chunk.length} 个账户`)

            try {
                const stats = await this.runTasks(chunk, runStartTime ?? runStartTimeFromMaster ?? Date.now())

                // Send and flush before exit
                if (process.send) {
                    process.send({ __stats: stats })
                }

                await cleanupAllBrowsers()
                await flushAllWebhooks()
                process.exit(0)
            } catch (error) {
                this.logger.error(
                    'main',
                    'CLUSTER-WORKER-ERROR',
                    `工作进程任务崩溃: ${error instanceof Error ? error.message : String(error)}`
                )

                await cleanupAllBrowsers()
                await flushAllWebhooks()
                process.exit(1)
            }
        })
    }

    private async runTasks(accounts: Account[], runStartTime: number): Promise<AccountStats[]> {
        const accountStats: AccountStats[] = []

        for (const account of accounts) {
            const accountStartTime = Date.now()
            const accountEmail = account.email
            this.userData.userName = this.utils.getEmailUsername(accountEmail)

            const intensityName = this.resolveIntensityName(account)
            const intensityProfile = this.config.intensityProfiles?.[intensityName]

            // 低强度档位：每天最多执行一次（07:00 与 20:00 两轮 cron 只吃一轮，降低行为密度）
            if (intensityProfile?.oncePerDay && this.isDailyRunDone(accountEmail)) {
                this.logger.info(
                    'main',
                    'INTENSITY-SKIP',
                    `低强度账号今日已执行过，跳过本轮 | ${accountEmail} | 档位=${intensityName}`
                )
                continue
            }

            let accountFlowOk = false

            try {
                this.logger.info('main', 'ACCOUNT-START', `开始处理账户: ${accountEmail} | 地区: ${account.geoLocale}`)

                this.axios = new AxiosClient(account.proxy)

                const result: { initialPoints: number; collectedPoints: number } | undefined = await this.Main(
                    account
                ).catch(error => {
                    void this.logger.error(
                        true,
                        'FLOW',
                        `移动端流程失败 ${accountEmail}: ${error instanceof Error ? error.message : String(error)}`
                    )
                    return undefined
                })

                const durationSeconds = ((Date.now() - accountStartTime) / 1000).toFixed(1)

                if (result) {
                    accountFlowOk = true

                    const collectedPoints = result.collectedPoints ?? 0
                    const accountInitialPoints = result.initialPoints ?? 0
                    const accountFinalPoints = accountInitialPoints + collectedPoints

                    accountStats.push({
                        email: accountEmail,
                        initialPoints: accountInitialPoints,
                        finalPoints: accountFinalPoints,
                        collectedPoints: collectedPoints,
                        duration: parseFloat(durationSeconds),
                        success: true
                    })

                    this.logger.info(
                        'main',
                        'ACCOUNT-END',
                        `账户处理完成: ${accountEmail} | 总积分: +${collectedPoints} | 原积分: ${accountInitialPoints} → 新积分: ${accountFinalPoints} | 耗时: ${durationSeconds}秒`,
                        'green'
                    )
                } else {
                    accountStats.push({
                        email: accountEmail,
                        initialPoints: 0,
                        finalPoints: 0,
                        collectedPoints: 0,
                        duration: parseFloat(durationSeconds),
                        success: false,
                        error: 'Flow failed'
                    })
                }
            } catch (error) {
                const durationSeconds = ((Date.now() - accountStartTime) / 1000).toFixed(1)
                this.logger.error(
                    'main',
                    'ACCOUNT-ERROR',
                    `${accountEmail}: ${error instanceof Error ? error.message : String(error)}`
                )

                accountStats.push({
                    email: accountEmail,
                    initialPoints: 0,
                    finalPoints: 0,
                    collectedPoints: 0,
                    duration: parseFloat(durationSeconds),
                    success: false,
                    error: error instanceof Error ? error.message : String(error)
                })
            }

            // 只有成功跑完才记「今日已跑」；失败则保留 20:00 轮补跑一次的机会
            if (intensityProfile?.oncePerDay && accountFlowOk) {
                this.markDailyRunDone(accountEmail)
            } else if (intensityProfile?.oncePerDay) {
                this.logger.warn(
                    'main',
                    'INTENSITY',
                    `低强度账号本轮未成功完成，保留 20:00 轮补跑机会 | ${accountEmail}`
                )
            }

            // 账号之间拉开随机间隔：避免同一 IP 上短时间内连续处理多个账号
            const remainingAccounts = accounts.length - accounts.indexOf(account) - 1
            if (remainingAccounts > 0) {
                const gapConfig = intensityProfile?.accountGap ?? { min: '14min', max: '32min' }
                const gapMs = this.utils.longTailDelay(gapConfig.min, gapConfig.max, 0.25, 1.8)
                const gapMinutes = (gapMs / 1000 / 60).toFixed(1)
                this.logger.info(
                    'main',
                    'ACCOUNT-GAP',
                    `账号间隔 ${gapMinutes} 分钟后再处理下一个账户 | 剩余 ${remainingAccounts} 个`
                )
                await this.utils.wait(gapMs)
            }
        }

        if (this.config.clusters <= 1 && cluster.isPrimary) {
            const totalCollectedPoints = accountStats.reduce((sum, s) => sum + s.collectedPoints, 0)
            const totalInitialPoints = accountStats.reduce((sum, s) => sum + s.initialPoints, 0)
            const totalFinalPoints = accountStats.reduce((sum, s) => sum + s.finalPoints, 0)
            const totalDurationMinutes = ((Date.now() - runStartTime) / 1000 / 60).toFixed(1)

            this.logger.info(
                'main',
                'RUN-END',
                `所有账户已完成 | 已处理账户: ${accountStats.length} | 总获得积分: +${totalCollectedPoints} | 原总积分: ${totalInitialPoints} → 新总积分: ${totalFinalPoints} | 总运行时间: ${totalDurationMinutes}分钟`,
                'green'
            )

            await cleanupAllBrowsers()
            await flushAllWebhooks()
            process.exit(0)
        }

        return accountStats
    }

    async Main(account: Account): Promise<{ initialPoints: number; collectedPoints: number }> {
        const accountEmail = account.email
        this.logger.info('main', 'FLOW', `开始会话 ${accountEmail}`)

        // 按账号应用强度档位（搜索限量/间隔拉长/活动开关），会话结束后恢复全局配置
        const restoreIntensity = this.applyIntensity(account)

        let mobileSession: BrowserSession | null = null
        let mobileContextClosed = false

        try {
            return await executionContext.run({ isMobile: true, account }, async () => {
                mobileSession = await this.browserFactory.createBrowser(account)
                const initialContext: BrowserContext = mobileSession.context
                this.mainMobilePage = await initialContext.newPage()

                this.logger.info('main', 'BROWSER', `移动端浏览器已启动 | ${accountEmail}`)

                await this.login.login(this.mainMobilePage, account)

                try {
                    this.accessToken = await this.login.getAppAccessToken(this.mainMobilePage, accountEmail)
                } catch (error) {
                    this.logger.error(
                        'main',
                        'FLOW',
                        `获取移动端访问令牌失败: ${error instanceof Error ? error.message : String(error)}`
                    )
                }

                this.cookies.mobile = await initialContext.cookies()
                this.fingerprint = mobileSession.fingerprint

                const data: DashboardData = await this.browser.func.getDashboardData()
                const appData: AppDashboardData = await this.browser.func.getAppDashboardData()

                // Set geo
                this.userData.geoLocale =
                    account.geoLocale === 'auto' ? data.userProfile.attributes.country : account.geoLocale.toLowerCase()
                if (this.userData.geoLocale.length > 2) {
                    this.logger.warn(
                        'main',
                        'GEO-LOCALE',
                        `提供的 geoLocale 超过2个字符 (${this.userData.geoLocale} | auto=${account.geoLocale === 'auto'})，这可能是无效的并可能导致错误！`
                    )
                }

                // 语言：账号级 langCode 优先（accounts.json 写 "langCode": "zh"），缺省简体中文。
                // 2026-12-02 修复：这里以前从未赋值，userData.langCode 恒为构造函数里的 'en'，
                // 导致仪表盘 URL 拼成 setlang=en（英文界面），搜索查询也走英文。
                this.userData.langCode = (account.langCode || 'zh-hans').toLowerCase()
                this.logger.info('main', 'LANG-CODE', `界面与查询语言: ${this.userData.langCode} | ${accountEmail}`)

                this.userData.initialPoints = data.userStatus.availablePoints
                this.userData.currentPoints = data.userStatus.availablePoints
                const initialPoints = this.userData.initialPoints ?? 0

                const browserEarnable = await this.browser.func.getBrowserEarnablePoints()
                const appEarnable = await this.browser.func.getAppEarnablePoints()

                this.pointsCanCollect = browserEarnable.mobileSearchPoints + (appEarnable?.totalEarnablePoints ?? 0)

                this.logger.info(
                    'main',
                    'POINTS',
                    `今日可赚积分 | 移动端: ${this.pointsCanCollect} | 浏览器: ${
                        browserEarnable.mobileSearchPoints
                    } | 应用: ${appEarnable?.totalEarnablePoints ?? 0} | ${accountEmail} | 地区: ${this.userData.geoLocale}`
                )

                if (this.config.workers.doAppPromotions) await this.workers.doAppPromotions(appData)
                if (this.config.workers.doDailySet) await this.workers.doDailySet(data, this.mainMobilePage)
                if (this.config.workers.doSpecialPromotions) await this.workers.doSpecialPromotions(data)
                if (this.config.workers.doMorePromotions) await this.workers.doMorePromotions(data, this.mainMobilePage)
                if (this.config.workers.doDailyCheckIn) await this.activities.doDailyCheckIn()
                if (this.config.workers.doReadToEarn) await this.activities.doReadToEarn()
                if (this.config.workers.doPunchCards) await this.workers.doPunchCards(data, this.mainMobilePage)
                if (this.config.workers.doClaimDashboardPoints)
                    await this.activities.doClaimDashboardPoints(this.mainMobilePage)

                const searchPoints = await this.browser.func.getSearchPoints()
                const missingSearchPoints = this.browser.func.missingSearchPoints(searchPoints, true)

                this.cookies.mobile = await initialContext.cookies()

                const { mobilePoints, desktopPoints } = await this.searchManager.doSearches(
                    data,
                    missingSearchPoints,
                    mobileSession,
                    account,
                    accountEmail
                )

                mobileContextClosed = true

                this.userData.gainedPoints = mobilePoints + desktopPoints

                const finalPoints = await this.browser.func.getCurrentPoints()
                const collectedPoints = finalPoints - initialPoints

                this.logger.info(
                    'main',
                    'FLOW',
                    `已获得: +${collectedPoints} | 移动端: +${mobilePoints} | 桌面端: +${desktopPoints} | ${accountEmail}`
                )

                if (this.config.workers.doContinuousSearch && this.config.continuousSearch.enabled) {
                    this.logger.info('main', 'CONTINUOUS-SEARCH', `开始持续搜索阶段 | ${accountEmail}`)

                    const locale = (this.userData.geoLocale ?? 'US').toUpperCase()
                    const langCode = (this.userData.langCode ?? 'zh-hans').toLowerCase()

                    const queries = await this.queryCore.queryManager({
                        shuffle: true,
                        related: true,
                        langCode,
                        geoLocale: locale
                    })

                    if (queries.length > 0) {
                        let continuousPage = this.mainMobilePage
                        const isMobile = this.config.continuousSearch.useMobile
                        const useDesktop = this.config.continuousSearch.useDesktop

                        let continuousSession = mobileSession

                        if (!isMobile || useDesktop) {
                            try {
                                this.logger.info('main', 'CONTINUOUS-SEARCH', '为持续搜索创建新的浏览器会话')
                                continuousSession = await this.browserFactory.createBrowser(account)
                                continuousPage = await continuousSession.context.newPage()
                            } catch (error) {
                                this.logger.error(
                                    'main',
                                    'CONTINUOUS-SEARCH',
                                    `创建持续搜索浏览器失败: ${error instanceof Error ? error.message : String(error)}`
                                )
                            }
                        }

                        const result = await this.continuousSearchManager.runContinuousSearch(
                            continuousPage,
                            isMobile,
                            queries,
                            continuousSession !== mobileSession ? continuousSession : undefined
                        )

                        if (continuousSession !== mobileSession && continuousSession) {
                            try {
                                await this.browser.func.closeBrowser(continuousSession.context, accountEmail)
                                this.logger.debug('main', 'CONTINUOUS-SEARCH', '已关闭持续搜索浏览器')
                            } catch {}
                        }

                        this.logger.info(
                            'main',
                            'CONTINUOUS-SEARCH',
                            `持续搜索完成 | 搜索次数=${result.searchCount} | 持续时间=${(result.duration / 1000 / 60).toFixed(1)}分钟 | ${accountEmail}`
                        )
                    } else {
                        this.logger.warn('main', 'CONTINUOUS-SEARCH', `无法获取搜索词，跳过持续搜索 | ${accountEmail}`)
                    }
                }

                return {
                    initialPoints,
                    collectedPoints: collectedPoints || 0
                }
            })
        } finally {
            if (mobileSession && !mobileContextClosed) {
                try {
                    await executionContext.run({ isMobile: true, account }, async () => {
                        await this.browser.func.closeBrowser(mobileSession!.context, accountEmail)
                    })
                } catch {}
            }
            restoreIntensity()
        }
    }
}

export { executionContext }

async function main(): Promise<void> {
    checkNodeVersion()
    const rewardsBot = new MicrosoftRewardsBot()

    process.on('beforeExit', async () => {
        await cleanupAllBrowsers()
        await flushAllWebhooks()
    })
    process.on('SIGINT', async () => {
        rewardsBot.logger.warn('main', 'PROCESS', '收到 SIGINT 信号，正在刷新并退出...')
        await cleanupAllBrowsers()
        await flushAllWebhooks()
        process.exit(130)
    })
    process.on('SIGTERM', async () => {
        rewardsBot.logger.warn('main', 'PROCESS', '收到 SIGTERM 信号，正在刷新并退出...')
        await cleanupAllBrowsers()
        await flushAllWebhooks()
        process.exit(143)
    })
    process.on('uncaughtException', async error => {
        rewardsBot.logger.error('main', 'UNCAUGHT-EXCEPTION', error)
        await cleanupAllBrowsers()
        await flushAllWebhooks()
        process.exit(1)
    })
    process.on('unhandledRejection', async reason => {
        rewardsBot.logger.error('main', 'UNHANDLED-REJECTION', reason as Error)
        await cleanupAllBrowsers()
        await flushAllWebhooks()
        process.exit(1)
    })

    try {
        await rewardsBot.initialize()
        await rewardsBot.run()
    } catch (error) {
        rewardsBot.logger.error('main', 'MAIN-ERROR', error as Error)
        await cleanupAllBrowsers()
        await flushAllWebhooks()
        process.exit(1)
    }
}

main().catch(async error => {
    const tmpBot = new MicrosoftRewardsBot()
    tmpBot.logger.error('main', 'MAIN-ERROR', error as Error)
    await flushAllWebhooks()
    process.exit(1)
})
