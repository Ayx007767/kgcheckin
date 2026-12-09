/**
 * 多渠道通知模块
 * 支持以下通知渠道（通过环境变量 / GitHub Secrets 配置）：
 *
 *  1. 企业微信机器人   WECOM_BOT_KEY          (webhook key)
 *  2. 钉钉机器人       DINGTALK_BOT_KEY       (+ 可选 DINGTALK_SECRET)
 *  3. 飞书机器人       FEISHU_BOT_KEY         (webhook key)
 *  4. 云湖机器人       YUNHU_BOT_KEY          (webhook key)
 *  5. Server酱         SERVERCHAN_SENDKEY     (sendkey)
 *  6. PushPlus         PUSHPLUS_TOKEN         (+ 可选 PUSHPLUS_TOPIC)
 *  7. Telegram Bot     TG_BOT_TOKEN + TG_CHAT_ID
 *  8. Bark (iOS)       BARK_KEY               (+ 可选 BARK_GROUP)
 *  9. Discord Webhook  DISCORD_WEBHOOK        (完整 URL)
 * 10. 邮箱 SMTP        MAIL_HOST, MAIL_PORT, MAIL_USER, MAIL_PASS, MAIL_TO
 *
 * 所有渠道均使用 Node.js 内置模块，无外部依赖。
 */

import crypto from 'node:crypto'
import tls from 'node:tls'
import net from 'node:net'
import { printGreen, printRed, printYellow } from './colorOut.js'

/* ------------------------------------------------------------------ */
/*  各渠道发送实现                                                      */
/* ------------------------------------------------------------------ */

// 所有渠道统一加超时：某个渠道挂住会拖住整个通知阶段，
// 进而把真正的错误退出码一起吞掉（通知在抛错之前发送）。
const NOTIFY_TIMEOUT_MS = 15000

function withTimeout(promise) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`超时 ${NOTIFY_TIMEOUT_MS}ms`)), NOTIFY_TIMEOUT_MS)
    ),
  ])
}

/**
 * 判断「HTTP 200 但业务失败」的响应。
 *
 * 企业微信/飞书/云湖/Server酱/PushPlus 在 key 无效、关键词不匹配等情况下
 * 仍然返回 HTTP 200，业务码放在响应体里。原实现直接 `return resp.ok`，
 * 于是「发送成功」是假的——用户以为收到告警，实际一条没发出去。
 *
 * @param {'wecom'|'feishu'|'yunhu'|'serverchan'|'pushplus'} kind
 * @param {any} data 解析后的响应体
 * @param {Response} resp
 * @returns {boolean}
 */
function checkBusinessOk(kind, data, resp) {
  if (!resp.ok) return false
  if (!data || typeof data !== 'object') {
    // 无法解析响应体：只有 HTTP 200 而没有业务码时不强判失败
    return resp.ok
  }
  switch (kind) {
    case 'wecom':
      // {"errcode":0,"errmsg":"ok"}
      if (data.errcode !== undefined) {
        if (data.errcode !== 0) printRed(`企业微信业务失败: ${data.errmsg || data.errcode}`)
        return data.errcode === 0
      }
      return true
    case 'feishu':
      // 新格式 {"code":0,...}；旧格式 {"StatusCode":0,...}
      if (data.code !== undefined) {
        if (data.code !== 0) printRed(`飞书业务失败: ${data.msg || data.code}`)
        return data.code === 0
      }
      if (data.StatusCode !== undefined) return data.StatusCode === 0
      return true
    case 'yunhu':
      if (data.code !== undefined) {
        if (data.code !== 0) printRed(`云湖业务失败: ${data.msg || data.code}`)
        return data.code === 0
      }
      return true
    case 'serverchan':
      // {"code":0,...}
      if (data.code !== undefined) {
        if (data.code !== 0) printRed(`Server酱业务失败: ${data.message || data.code}`)
        return data.code === 0
      }
      return true
    case 'pushplus':
      // {"code":200,...}
      if (data.code !== undefined) {
        if (data.code !== 200) printRed(`PushPlus业务失败: ${data.msg || data.code}`)
        return data.code === 200
      }
      return true
    default:
      return true
  }
}

/** 安全解析响应体（非 JSON 时返回 null，不抛错） */
async function readJson(resp) {
  try {
    return await resp.json()
  } catch {
    return null
  }
}

// 1. 企业微信机器人
async function sendWeCom(title, content, key) {
  const url = `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${key}`
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      msgtype: 'text',
      text: { content: `${title}\n\n${content}` },
    }),
  })
  return checkBusinessOk('wecom', await readJson(resp), resp)
}

// 2. 钉钉机器人
async function sendDingTalk(title, content, key, secret) {
  let url = `https://oapi.dingtalk.com/robot/send?access_token=${key}`
  if (secret) {
    const timestamp = Date.now()
    const stringToSign = `${timestamp}\n${secret}`
    const sign = crypto
      .createHmac('sha256', secret)
      .update(stringToSign)
      .digest('base64')
    url += `&timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`
  }
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      msgtype: 'markdown',
      markdown: { title, text: `### ${title}\n\n${content}` },
    }),
  })
  // 钉钉接口即使 HTTP 200 也可能业务失败（errcode != 0），必须解析响应体，
  // 否则关键词不匹配 / 加签错误 / access_token 无效 / IP 白名单等都会被
  // 误判为发送成功。失败时打印真实原因并返回 false。
  const data = await resp.json().catch(() => null)
  if (!data || data.errcode !== 0) {
    printRed(`钉钉发送失败: ${data?.errmsg || `HTTP ${resp.status}`}`)
    return false
  }
  return true
}

// 3. 飞书机器人
async function sendFeishu(title, content, key) {
  const url = `https://open.feishu.cn/open-apis/bot/v2/hook/${key}`
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      msg_type: 'text',
      content: { text: `${title}\n\n${content}` },
    }),
  })
  return checkBusinessOk('feishu', await readJson(resp), resp)
}

// 4. 云湖机器人
async function sendYunhu(title, content, key) {
  const url = `https://www.yhchat.com/bot/send?key=${key}`
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      msg: { text: `${title}\n\n${content}` },
    }),
  })
  return checkBusinessOk('yunhu', await readJson(resp), resp)
}

// 5. Server酱
async function sendServerChan(title, content, sendkey) {
  const url = `https://sctapi.ftqq.com/${sendkey}.send`
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ title, desp: content }),
  })
  return checkBusinessOk('serverchan', await readJson(resp), resp)
}

// 6. PushPlus
async function sendPushPlus(title, content, token, topic) {
  const url = 'https://www.pushplus.plus/send'
  const body = { token, title, content, template: 'txt' }
  if (topic) body.topic = topic
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return checkBusinessOk('pushplus', await readJson(resp), resp)
}

// 7. Telegram Bot
async function sendTelegram(title, content, botToken, chatId) {
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: `*${title}*\n\n${content}`,
      parse_mode: 'Markdown',
    }),
  })
  // Telegram 失败时返回 {"ok":false,"description":"..."}，HTTP 状态也可能是 4xx
  const data = await readJson(resp)
  if (!resp.ok || (data && data.ok === false)) {
    printRed(`Telegram 发送失败: ${data?.description || `HTTP ${resp.status}`}`)
    return false
  }
  return true
}

// 8. Bark (iOS 推送)
async function sendBark(title, content, key, group) {
  const base = key.startsWith('http') ? key : `https://api.day.app/${key}`
  const url = `${base}/${encodeURIComponent(title)}/${encodeURIComponent(content)}`
  const params = new URLSearchParams()
  if (group) params.set('group', group)
  const finalUrl = params.toString() ? `${url}?${params}` : url
  const resp = await fetch(finalUrl)
  return resp.ok
}

// 9. Discord Webhook
async function sendDiscord(title, content, webhookUrl) {
  const resp = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: `**${title}**\n\n${content}`.slice(0, 2000),
    }),
  })
  return resp.ok
}

// 10. 邮箱 SMTP（使用 node:net/node:tls 实现最小 SMTP 客户端）
// 支持隐式 TLS（端口 465）和 STARTTLS（端口 587/25）
function sendMailSMTP(title, content, cfg) {
  return new Promise((resolve, reject) => {
    const { host, port, user, pass, to } = cfg

    // 入口校验：环境变量拼错/漏配时，原实现会用 "undefined" 去做 AUTH，
    // 服务器返回 535 而错误信息只说「认证失败」，排查方向完全被带偏。
    const missing = []
    if (!host) missing.push('MAIL_HOST')
    if (!user) missing.push('MAIL_USER')
    if (!pass) missing.push('MAIL_PASS')
    if (!to) missing.push('MAIL_TO')
    if (missing.length > 0) {
      reject(new Error(`邮箱通知缺少配置: ${missing.join(', ')}`))
      return
    }

    const from = user
    const subject = `=?UTF-8?B?${Buffer.from(title).toString('base64')}?=`
    const date = new Date().toUTCString()
    const messageId = `<${Date.now()}.${Math.random().toString(36).slice(2)}@kgcheckin>`

    // SMTP dot-stuffing：正文任意以 "." 开头的行必须再补一个点，
    // 否则会被服务器当作数据结束符（<CR><LF>.<CR><LF>）提前截断邮件。
    const safeContent = String(content).replace(/^\./gm, '..')

    const mailBody = [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Date: ${date}`,
      `Message-ID: ${messageId}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      safeContent,
    ].join('\r\n')

    // 隐式 TLS (465) 直接 TLS 连接；STARTTLS (587/25) 先明文再升级
    const smtpPort = Number(port) || 465
    const useSTARTTLS = smtpPort !== 465

    // SMTP 会话状态机
    // 隐式 TLS:  GREETING → EHLO_SENT → AUTH 流程
    // STARTTLS:  GREETING → EHLO_SENT → STARTTLS_SENT → TLS_UPGRADED → EHLO2_SENT → AUTH 流程
    let state = 'GREETING'
    let buffer = ''
    let socket
    let tlsSocket
    let timer
    let completed = false
    let settled = false
    function finish(success, err) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (success) resolve(true)
      else reject(err || new Error('SMTP 会话异常终止'))
    }

    // AUTH 流程命令序列（EHLO 之后依次执行）
    const authCommands = [
      'AUTH LOGIN',
      Buffer.from(user).toString('base64'),
      Buffer.from(pass).toString('base64'),
      `MAIL FROM:<${from}>`,
      `RCPT TO:<${to}>`,
      'DATA',
      mailBody.replace(/\r?\n/g, '\r\n') + '\r\n.',
      'QUIT',
    ]
    let authStep = 0

    function sendCmd(cmd) {
      socket.write(cmd + '\r\n')
    }

    function processData(line) {
      // 空行/非标准响应要跳过：原来直接 slice 成 NaN，
      // NaN 会绕过 code>=400 的失败判断，可能把错误当成功。
      const code = parseInt(String(line).slice(0, 3), 10)
      if (Number.isNaN(code)) return

      if (code >= 400) {
        socket.destroy()
        finish(false, new Error(`SMTP 错误: ${line}`))
        return
      }

      // 等待多行响应结束（中间行以 "code-" 开头，最后一行以 "code " 开头）
      if (String(line)[3] === '-') return

      switch (state) {
        case 'GREETING':
          // 收到 220 服务器就绪 → 发送 EHLO
          sendCmd('EHLO kgcheckin')
          state = 'EHLO_SENT'
          break

        case 'EHLO_SENT':
          if (useSTARTTLS) {
            // STARTTLS 模式：EHLO 响应后发送 STARTTLS
            sendCmd('STARTTLS')
            state = 'STARTTLS_SENT'
          } else {
            // 隐式 TLS：直接进入 AUTH 流程
            state = 'AUTH'
            authStep = 0
            sendCmd(authCommands[authStep++])
          }
          break

        case 'STARTTLS_SENT':
          // 收到 220 → 升级为 TLS
          if (code !== 220) {
            socket.destroy()
            finish(false, new Error(`STARTTLS 失败: ${line}`))
            return
          }
          tlsSocket = tls.connect({ socket, host, rejectUnauthorized: true })
          tlsSocket.setEncoding('utf8')
          tlsSocket.on('data', (chunk) => { handleChunk(chunk) })
          tlsSocket.on('end', () => finish(completed))
          tlsSocket.on('close', () => finish(completed))
          tlsSocket.on('error', (err) => finish(false, err))
          socket = tlsSocket
          // 升级后重新发送 EHLO
          sendCmd('EHLO kgcheckin')
          state = 'EHLO2_SENT'
          break

        case 'EHLO2_SENT':
          // STARTTLS 升级后的第二次 EHLO 响应 → 进入 AUTH 流程
          state = 'AUTH'
          authStep = 0
          sendCmd(authCommands[authStep++])
          break

        case 'AUTH':
          if (authStep < authCommands.length) {
            const cmd = authCommands[authStep]
            // 邮件内容已被服务器接受（DATA 后的终止响应）→ 视为发送成功
            if (cmd === 'QUIT') completed = true
            sendCmd(authCommands[authStep++])
          } else if (code === 221) {
            completed = true
          }
          break
      }
    }

    function handleChunk(chunk) {
      buffer += chunk
      while (true) {
        const idx = buffer.indexOf('\r\n')
        if (idx === -1) break
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        resetTimer() // 每收到一次服务器响应就重置预算
        processData(line)
      }
    }

    // 超时保护：原来整段会话只有 15 秒，且从建立连接起就开始计时，
    // 而 TLS 握手 + EHLO + AUTH LOGIN + 60 秒级 DATA 传输通常会超过这个值，
    // 结果是「邮件其实发出去了，却报 SMTP 超时」。改为可配置的 45 秒总预算，
    // 并在每个阶段收到响应时重置，避免正常慢速被误判。
    const TOTAL_TIMEOUT_MS = Number(process.env.MAIL_TIMEOUT_MS) || 45000
    function resetTimer() {
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (socket) socket.destroy()
        finish(false, new Error(`SMTP 超时（${TOTAL_TIMEOUT_MS}ms 内未完成）`))
      }, TOTAL_TIMEOUT_MS)
    }
    resetTimer()

    if (useSTARTTLS) {
      // STARTTLS：先明文连接
      socket = net.connect(smtpPort, host, () => {})
    } else {
      // 隐式 TLS：直接 TLS 连接
      socket = tls.connect(
        { host, port: smtpPort, rejectUnauthorized: true },
        () => {}
      )
    }

    socket.setEncoding('utf8')
    socket.on('data', (chunk) => handleChunk(chunk))
    socket.on('end', () => finish(completed))
    socket.on('close', () => finish(completed))
    socket.on('error', (err) => finish(false, err))
  })
}

/* ------------------------------------------------------------------ */
/*  统一发送入口                                                        */
/* ------------------------------------------------------------------ */

/**
 * 发送通知到所有已配置的渠道
 * @param {string} title - 通知标题
 * @param {string} content - 通知正文（纯文本）
 */
async function sendNotify(title, content) {
  const channels = []

  // 收集所有已配置的渠道
  if (process.env.WECOM_BOT_KEY) {
    channels.push({ name: '企业微信', fn: () => sendWeCom(title, content, process.env.WECOM_BOT_KEY) })
  }
  if (process.env.DINGTALK_BOT_KEY) {
    channels.push({ name: '钉钉', fn: () => sendDingTalk(title, content, process.env.DINGTALK_BOT_KEY, process.env.DINGTALK_SECRET) })
  }
  if (process.env.FEISHU_BOT_KEY) {
    channels.push({ name: '飞书', fn: () => sendFeishu(title, content, process.env.FEISHU_BOT_KEY) })
  }
  if (process.env.YUNHU_BOT_KEY) {
    channels.push({ name: '云湖', fn: () => sendYunhu(title, content, process.env.YUNHU_BOT_KEY) })
  }
  if (process.env.SERVERCHAN_SENDKEY) {
    channels.push({ name: 'Server酱', fn: () => sendServerChan(title, content, process.env.SERVERCHAN_SENDKEY) })
  }
  if (process.env.PUSHPLUS_TOKEN) {
    channels.push({ name: 'PushPlus', fn: () => sendPushPlus(title, content, process.env.PUSHPLUS_TOKEN, process.env.PUSHPLUS_TOPIC) })
  }
  if (process.env.TG_BOT_TOKEN && process.env.TG_CHAT_ID) {
    channels.push({ name: 'Telegram', fn: () => sendTelegram(title, content, process.env.TG_BOT_TOKEN, process.env.TG_CHAT_ID) })
  }
  if (process.env.BARK_KEY) {
    channels.push({ name: 'Bark', fn: () => sendBark(title, content, process.env.BARK_KEY, process.env.BARK_GROUP) })
  }
  if (process.env.DISCORD_WEBHOOK) {
    channels.push({ name: 'Discord', fn: () => sendDiscord(title, content, process.env.DISCORD_WEBHOOK) })
  }
  if (process.env.MAIL_HOST && process.env.MAIL_USER && process.env.MAIL_PASS && process.env.MAIL_TO) {
    channels.push({
      name: '邮箱',
      fn: () => sendMailSMTP(title, content, {
        host: process.env.MAIL_HOST,
        port: process.env.MAIL_PORT || 465,
        user: process.env.MAIL_USER,
        pass: process.env.MAIL_PASS,
        to: process.env.MAIL_TO,
      }),
    })
  }

  if (channels.length === 0) {
    // 不再静默返回：新 fork 用户根本不知道通知是空的，
    // 一旦签到出问题就只能靠人去翻 Actions 日志。
    printYellow('未配置任何通知渠道（BARK_KEY / TG_BOT_TOKEN / SERVERCHAN_SENDKEY 等），本次结果不会推送')
    return { configured: false, success: 0, fail: 0 }
  }

  printYellow(`正在发送通知到 ${channels.length} 个渠道...`)
  // 保留渠道名：原实现在渠道抛异常时用「未知」，导致无法定位是哪个渠道坏了
  const results = await Promise.allSettled(channels.map(async (ch) => {
    const ok = await withTimeout(Promise.resolve().then(() => ch.fn()))
    return { name: ch.name, ok }
  }))

  let success = 0
  let fail = 0
  const failedNames = []
  for (let i = 0; i < results.length; i++) {
    const r = results[i]
    if (r.status === 'fulfilled' && r.value.ok) {
      printGreen(`  ✓ ${r.value.name} 发送成功`)
      success++
    } else {
      const name = r.status === 'fulfilled' ? r.value.name : channels[i].name
      const reason = r.status === 'rejected'
        ? (r.reason?.message || String(r.reason))
        : '渠道返回业务失败'
      printRed(`  ✗ ${name} 发送失败: ${reason}`)
      failedNames.push(name)
      fail++
    }
  }
  printYellow(`通知发送完成: ${success} 成功, ${fail} 失败`)
  if (fail > 0) printRed(`  失败渠道: ${failedNames.join('、')}`)
  return { configured: true, success, fail, failedNames }
}

export { sendNotify }
