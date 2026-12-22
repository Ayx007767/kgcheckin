import { printBlue, printGreen, printMagenta, printRed, printYellow } from "./utils/colorOut.js";
import { hasSecretWriteToken, setRepoSecret } from "./utils/githubSecrets.js";
import { maskDisplayName, maskIdentifier, sanitizeForLog, summarizeResponse } from "./utils/safeLog.js";
import { sendNotify } from "./utils/notify.js";
import { close_api, delay, send, startService, waitForApi } from "./utils/utils.js";

/**
 * 判定一个响应是否属于「登录态失效」（酷狗 20017/20018）。
 * 只有这两个业务码才代表 token 真的不能用；其余失败（网络抖动、网关 5xx、
 * 上游限流）都应按瞬时故障处理，不能据此要求用户重新登录。
 * @param {any} res
 * @returns {boolean}
 */
function isLoginExpired(res) {
  if (!res || typeof res !== 'object') return false
  const codes = [res.error_code, res.errcode, res?.data?.error_code, res?.data?.errcode]
  return codes.some((c) => c === 20017 || c === 20018)
}

/**
 * 尝试用 login_by_token 为单个账号换发新 token（酷狗登录态自愈）。
 *
 * 背景：酷狗登录 token 有有效期，且失效后签到接口一律返回 20018「登录信息失效」。
 * 原实现只在「周日」调用 /login/token 续期——一旦 token 在非周日失效，就只能等
 * 用户手工重新扫码登录，签到会连续失败到下次手工登录为止。这里把续期能力下沉为：
 * 任何时候发现登录态失效都先尝试自动续期，续期成功即写回 secret 并继续当天签到。
 *
 * 返回值必须区分三态，不能只给布尔：
 *  - 'rotated'    : 换到了新 token，需要写回 secret
 *  - 'stillValid' : 接口返回同一个 token，说明 token 本身有效（多半是 /user/detail
 *                   抖动），不应写 secret，也不应提示重新登录
 *  - 'failed'     : 续期失败，token 确实不可用，需要重新登录
 *
 * @param {{ userid: string, token: string }} user 需要续期的账号（'rotated' 时原地更新 token）
 * @returns {Promise<'rotated'|'stillValid'|'failed'>}
 */
async function refreshUserToken(user) {
  try {
    const headers = { 'cookie': 'token=' + user.token + '; userid=' + user.userid }
    const res = await send(`/login/token?timestrap=${Date.now()}`, "POST", headers)
    // 必须同时校验 token 是非空字符串，否则会把 user.token 写成 undefined，
    // 导致后续请求发出 token=undefined，且 JSON 序列化时 token 键被整体丢弃——
    // 账号会永久失去 token，只能重新扫码。
    const newToken = res?.data?.token
    if (res?.status === 1 && typeof newToken === 'string' && newToken.length > 0) {
      // 身份核对：换发出来的 token 必须属于同一个 userid，防止把别人的 token 写进来
      const newUserid = res?.data?.userid
      if (newUserid != null && String(newUserid) !== String(user.userid)) {
        printRed(`账号 ${maskIdentifier(user.userid)} 续期返回的 userid (${maskIdentifier(newUserid)}) 与原账号不一致，已拒绝采用`)
        return 'failed'
      }
      if (newToken !== user.token) {
        user.token = newToken
        printGreen(`账号 ${maskIdentifier(user.userid)} 已自动续期 token`)
        return 'rotated'
      }
      // 接口返回同一个 token：说明当前 token 仍有效，无需变更、无需写回
      return 'stillValid'
    }
    // 续期失败：区分「token 确实失效」与「接口异常」
    const cause = isLoginExpired(res) ? 'token 已失效' : '接口未返回有效 token'
    printYellow(`账号 ${maskIdentifier(user.userid)} 自动续期失败（${cause}）: ${JSON.stringify(summarizeResponse(res))}`)
  } catch (err) {
    printYellow(`账号 ${maskIdentifier(user.userid)} 自动续期异常: ${err && err.message ? err.message : String(err)}`)
  }
  return 'failed'
}

/**
 * 校验 userinfo 结构。secret 被写坏（非数组、缺 token）时尽早失败，
 * 否则 token=undefined 会换来一串 20018，排查成本高。
 * @param {any} userinfo
 */
function assertUserinfoValid(userinfo) {
  if (!Array.isArray(userinfo)) {
    throw new Error('USERINFO 不是数组，请重新运行「二维码登录」写入正确格式')
  }
  if (userinfo.length === 0) {
    throw new Error('USERINFO 为空（没有账号），本次无从签到。请运行「二维码登录」添加账号')
  }
  const bad = userinfo.filter((u) => !u || !u.userid || typeof u.token !== 'string' || u.token.length === 0)
  if (bad.length > 0) {
    throw new Error(`USERINFO 中有 ${bad.length} 个账号缺少 userid 或 token，请重新运行「二维码登录」`)
  }
}

/**
 * 判定某账号本次是否只是「今日已全部领完」的重复触发。
 * 条件必须同时满足：听歌接口返回 130012（今日已领取），且第一次 VIP 领取就返回
 * 30002（今天次数已用光），全程没有一次领取成功。
 * 只要还有领取成功或出现错误，就不能当成重复触发。
 * @param {string} listenStatus
 * @param {number} claimCount
 * @param {string} claimBreakReason
 * @returns {boolean}
 */
function isAccountAlreadyDone(listenStatus, claimCount, claimBreakReason) {
  return listenStatus === '今日已领取' && claimCount === 0 && claimBreakReason === 'quota'
}

async function main() {

  const USERINFO = process.env.USERINFO
  // 刷新token
  let needRefresh = false
  if (!USERINFO) {
    throw new Error("未配置 USERINFO，请先运行「二维码登录」")
  }
  let userinfo
  try {
    userinfo = JSON.parse(USERINFO)
  } catch (e) {
    throw new Error(`USERINFO 不是合法 JSON（secret 可能被写坏）：${e.message}`)
  }
  // 空数组 / 缺 token 会让主循环空转或发出 token=undefined，
  // 原实现空数组时会以「签到成功、账号数 0」exit 0，属假成功。
  assertUserinfoValid(userinfo)

  // 启动服务并等待就绪（避免冷启动竞态导致首个请求失败）
  const api = startService()
  try {
    await waitForApi()
  } catch (e) {
    close_api(api)
    throw e
  }

  // 固定按上海时区取日期与星期。
  // 原实现是「把时间戳 +8 小时后用 getDate()/getDay()」，这依赖 runner 本机时区为 UTC：
  // 一旦运行环境时区不是 UTC（本地跑、自建 runner、或 GitHub 改默认时区），
  // 8 小时会被重复补偿，日期与「是否周日」都会算错，导致周日 token 刷新错位。
  // 这里改用 Intl 显式指定 Asia/Shanghai，与运行环境时区解耦。
  const tzParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(new Date())
  const tzGet = (type) => tzParts.find((p) => p.type === type)?.value
  const yyyy = tzGet('year')
  const MM = tzGet('month')
  const DD = tzGet('day')
  const date = `${yyyy}-${MM}-${DD}`
  // 星期：Intl 英文缩写 -> 0-6（Sun=0），与 getDay() 语义一致
  const WEEKDAY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  const weekday = WEEKDAY[tzGet('weekday')]
  const isSunday = weekday === 0

  const errorMsg = {}
  // 通知结果收集
  const notifyResults = []
  let hasError = false

  try {
    // 开始签到
    for (const user of userinfo) {
      // 单账号异常隔离：任何一个账号的请求/解析出错，只记录该账号失败，
      // 不影响其余账号继续执行，也保证后续通知与 secret 刷新一定能触发。
      try {
        let headers = { 'cookie': 'token=' + user.token + '; userid=' + user.userid }
        let userDetail = await send(`/user/detail?timestrap=${Date.now()}`, "GET", headers)
        if (userDetail?.data?.nickname == null) {
          const safeUserId = maskIdentifier(user.userid)
          // 只有酷狗明确返回 20017/20018 才算「登录态失效」。
          // 网络抖动、网关 5xx、上游限流也会导致拿不到 nickname，若一律当成失效，
          // 就会把 token 明明有效的账号误判为「需要重新登录」，白白让用户重扫一次码。
          if (isLoginExpired(userDetail)) {
            printYellow(`账号 ${safeUserId} 登录态失效，尝试自动续期 token...`)
            const refreshed = await refreshUserToken(user)
            if (refreshed === 'rotated') {
              // 只有真正换到新 token 才需要写回 secret；'stillValid' 不写，避免无谓覆盖
              needRefresh = true
              headers = { 'cookie': 'token=' + user.token + '; userid=' + user.userid }
              userDetail = await send(`/user/detail?timestrap=${Date.now()}`, "GET", headers)
            } else if (refreshed === 'stillValid') {
              // token 本身有效，说明刚才是瞬时故障：重试一次即可
              printYellow(`账号 ${safeUserId} token 仍有效，重试获取账号信息...`)
              userDetail = await send(`/user/detail?timestrap=${Date.now()}`, "GET", headers)
            }
          } else {
            printYellow(`账号 ${safeUserId} 获取账号信息失败（疑似瞬时故障，非登录态失效），重试一次...`)
            userDetail = await send(`/user/detail?timestrap=${Date.now()}`, "GET", headers)
          }
          if (userDetail?.data?.nickname == null) {
            printRed(`token过期或账号不存在, userid: ${safeUserId}`)
            const hint = isLoginExpired(userDetail)
              ? '该账号需要重新登录：请运行 Actions「二维码登录」重新扫码（append_user 选「是」以保留其他账号）。'
              : '获取账号信息失败（接口异常/网络问题），若持续失败请稍后重试；确认是登录态问题再重新扫码。'
            printRed('  ↳ ' + hint)
            errorMsg[safeUserId] = {
              msg: `token过期或账号不存在, userid: ${safeUserId}`,
              data: summarizeResponse(userDetail)
            }
            notifyResults.push({
              nickname: safeUserId,
              status: '失败',
              listen: '账号不存在',
              vipClaim: '0/8',
              vipExpiry: '未知',
              error: hint
            })
            hasError = true
            continue
          }
        }
        const safeNickname = maskDisplayName(userDetail.data.nickname)
        printMagenta(`账号 ${safeNickname} 开始领取VIP...`)

        // 周日刷新token（token 生命周期维护）。
        // 复用 refreshUserToken 而不是自己再请求一次：后者只判 status==1，
        // 一旦接口返回 status=1 但没有 token，会把 user.token 写成 undefined，
        // 后续所有请求都变成 token=undefined，且 JSON 序列化时 token 键被丢弃，
        // 账号从此永久失去 token（只能重新扫码）。
        if (isSunday) {
          const result = await refreshUserToken(user)
          if (result === 'rotated') {
            needRefresh = true
            printYellow(`账号 ${safeNickname} 已按周日例行刷新 token`)
            headers = { 'cookie': 'token=' + user.token + '; userid=' + user.userid }
          }
        }

        // 开始听歌
        printYellow(`开始听歌领取VIP...`)
        // 听歌获取vip
        const listen = await send(`/youth/listen/song?timestrap=${Date.now()}`, "GET", headers)

        let listenStatus = '未知'
        if (listen.status === 1) {
          printGreen("听歌领取成功")
          listenStatus = '成功'
        } else if (listen.error_code === 130012) {
          printGreen("今日已领取")
          listenStatus = '今日已领取'
        } else {
          errorMsg[`${safeNickname} listen`] = summarizeResponse(listen)
          printRed("听歌领取失败")
          listenStatus = '失败'
          hasError = true
        }

        printYellow("开始领取VIP...")
        const CLAIM_TARGET = 8
        let claimCount = 0
        let claimAttempts = 0
        let claimBreakReason = 'done' // done | quota | error
        for (let i = 1; i <= CLAIM_TARGET; i++) {
          // ad获取vip
          const ad = await send(`/youth/vip?timestrap=${Date.now()}`, "GET", headers)
          claimAttempts = i
          if (ad.status === 1) {
            printGreen(`第${i}次领取成功`)
            claimCount++
            if (i != CLAIM_TARGET) {
              await delay(30 * 1000)
            }
          } else if (ad.error_code === 30002) {
            printGreen("今天次数已用光")
            claimBreakReason = 'quota'
            break
          } else {
            printRed(`第${i}次领取失败`)
            // 提前中断意味着后面几次领取机会被放弃，必须计入异常，
            // 否则账号会被误报成「成功」（原实现用 claimCount>0 判成功）。
            errorMsg[`${safeNickname} ad`] = summarizeResponse(ad)
            hasError = true
            claimBreakReason = 'error'
            break
          }
        }

        let vipExpiry = '未知'
        const vip_details = await send(`/user/vip/detail?timestrap=${Date.now()}`, "GET", headers)
        if (vip_details.status === 1 && Array.isArray(vip_details.data?.busi_vip) && vip_details.data.busi_vip.length > 0) {
          vipExpiry = vip_details.data.busi_vip[0].vip_end_time
          printBlue(`今天是：${date}`)
          printBlue(`VIP到期时间：${vipExpiry}\n`)
        } else {
          printRed("获取失败\n")
          errorMsg[`${safeNickname} vip_details`] = summarizeResponse(vip_details)
          hasError = true
        }

        // 状态与统计口径：
        // - 分母固定为 CLAIM_TARGET（今天的目标额），另附实际尝试次数，
        //   避免出现「2/3」这种看起来像「差一次就满额」的误导读数；
        // - 因错误提前中断 → 部分失败；因额度用尽 → 正常结束。
        const accountStatus = (listenStatus === '失败' || claimBreakReason === 'error')
          ? '部分失败'
          : (claimCount === 0 && claimBreakReason !== 'quota' ? '部分失败' : '成功')
        let claimText = `${claimCount}/${CLAIM_TARGET}`
        if (claimBreakReason === 'quota') claimText += '（今日额度已用尽）'
        if (claimBreakReason === 'error') claimText += `（第 ${claimAttempts} 次报错后中断）`

        const alreadyDone = isAccountAlreadyDone(listenStatus, claimCount, claimBreakReason)
        notifyResults.push({
          nickname: safeNickname,
          status: accountStatus,
          listen: listenStatus,
          vipClaim: claimText,
          vipExpiry,
          error: claimBreakReason === 'error' ? '领取中断' : '',
          alreadyDone
        })
      } catch (err) {
        const safeUserId = maskIdentifier(user.userid || '未知')
        printRed(`账号 ${safeUserId} 处理异常：${err && err.message ? err.message : String(err)}`)
        errorMsg[safeUserId] = { msg: '处理异常', error: err && err.message ? err.message : String(err) }
        notifyResults.push({
          nickname: safeUserId,
          status: '失败',
          listen: '异常',
          // 不要硬写 0/8：前面可能已经领到若干次，硬写会少报
          vipClaim: '未知（中途异常）',
          vipExpiry: '未知',
          error: err && err.message ? err.message : String(err)
        })
        hasError = true
        continue
      }
    }

  } finally {
    close_api(api)
  }

  // 更新secret <USERINFO>（使用完整 userinfo 数组，保留所有用户包括过期账号）
  let secretError = null
  if (needRefresh) {
    if (hasSecretWriteToken()) {
      const userinfoJSON = JSON.stringify(userinfo)
      try {
        setRepoSecret("USERINFO", userinfoJSON)
        printGreen("secret <USERINFO> token刷新成功")
      } catch (error) {
        printRed("token刷新失败")
        console.dir(sanitizeForLog({ message: error.message }), { depth: null })
        secretError = new Error("secret <USERINFO> token刷新失败")
      }
    } else {
      // 没配 PAT 时续期结果只活在内存里，下次运行又会用旧 token 重来一遍。
      // 不能只打一行黄字就继续（这正是造成静默失败的那类写法），要计入失败。
      printRed("存在账号需要刷新 token，但未配置 PAT/GH_TOKEN，新 token 无法保存")
      secretError = new Error(
        "token 已续期但未能写回 secret（未配置 PAT）。请添加 PAT 后重试，否则下次运行仍会用旧 token。"
      )
    }
  }

  // 同日重复触发去重：每天配置了多个兜底定时，若本日所有账号都只是
  // 「今日已领取 + 次数已用光」，说明当天第一次运行已经把签到做完；
  // 此时跳过重复通知，避免一天收到多封 0/8 的重复邮件。
  // 只有全部账号都干净地已领取、没有错误且 token 写回无异常时才静默，
  // 任何失败或异常仍会照常发送通知。
  const allAlreadyDone = !hasError && !secretError && notifyResults.length > 0 &&
    notifyResults.every(r => r.alreadyDone === true)

  let notifyError = null
  if (allAlreadyDone) {
    printBlue(`日期：${date}`)
    printYellow(`今日 ${notifyResults.length} 个账号均已领取过（同日兜底触发），跳过重复通知`)
  } else {
    // 构建通知内容（放在 secret 更新之后、错误抛出之前，确保始终执行）
    // 标题以「是否有失败项」为准，而不是只看 hasError，避免 30002/额度类
    // 中性情况与错误判定分叉导致标题与正文自相矛盾。
    const hasFailure = hasError || notifyResults.some(r => r.status !== '成功')
    const title = `酷狗签到${hasFailure ? '异常' : '成功'} ${date}`
    let content = `📅 日期: ${date}\n`
    content += `📊 账号数: ${notifyResults.length}\n`
    const successCount = notifyResults.filter(r => r.status === '成功').length
    const failCount = notifyResults.length - successCount
    content += `✅ 成功: ${successCount}  ❌ 失败: ${failCount}\n`

    for (const r of notifyResults) {
      content += `\n【${r.nickname}】\n`
      content += `  🎵 听歌领取: ${r.listen}\n`
      content += `  🎁 VIP领取: ${r.vipClaim} 次\n`
      content += `  ⏰ VIP到期: ${r.vipExpiry}\n`
      if (r.error) {
        content += `  ⚠️ 错误: ${r.error}\n`
      }
    }

    if (secretError) {
      content += `\n⚠️ token 写回失败: ${secretError.message}\n`
    }

    // 发送通知（确保即使 secret 更新失败也能发出）
    try {
      const r = await sendNotify(title, content)
      if (r && r.configured === false) {
        printYellow("未配置任何通知渠道，本次结果不会推送（如需告警请配置 BARK_KEY / TG_BOT_TOKEN 等）")
      } else if (r && r.success === 0 && r.fail > 0) {
        notifyError = new Error(`全部 ${r.fail} 个通知渠道发送失败，结果未送达`)
      }
    } catch (e) {
      printYellow(`通知发送异常: ${e.message}`)
      notifyError = new Error(`通知发送异常: ${e.message}`)
    }
  }

  if (Object.keys(errorMsg).length > 0) {
    printRed("异常信息如下:")
    console.dir(sanitizeForLog(errorMsg), { depth: null })
    // 把 secret 写回失败也带上，避免它被「领取异常」盖掉
    if (secretError) printRed(`另有: ${secretError.message}`)
    throw new Error("领取异常")
  }

  if (secretError) {
    throw secretError
  }

  if (notifyError) {
    throw notifyError
  }

}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
