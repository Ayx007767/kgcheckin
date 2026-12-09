/*
失败兜底通知：当签到主流程在中途抛错（比如 USERINFO 缺失、本地 API 起不来、
token 彻底失效）时，main.js 里的 sendNotify 可能根本没执行到，
于是 job 失败却没有任何通知 —— 这正是「连续 17 天没人知道」的盲区。

本脚本以独立进程运行，只依赖邮箱环境变量，不依赖主流程是否跑通。
由 签到.yml 的 `if: failure()` 步骤调用。
*/
import { sendNotify } from './utils/notify.js'

function beijingNow() {
  const t = new Date(Date.now() + 8 * 60 * 60 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`
}

const repo = process.env.GITHUB_REPOSITORY || ''
const runId = process.env.GITHUB_RUN_ID || ''
const runUrl = repo && runId ? `https://github.com/${repo}/actions/runs/${runId}` : ''

const title = `酷狗签到失败 ${beijingNow()}`
const content = [
  '签到流程异常退出，本次未完成。',
  '',
  '可能原因：',
  '  · 酷狗登录 token 已彻底失效（需要重新运行「二维码登录」扫码）',
  '  · USERINFO secret 缺失或被写坏',
  '  · 本地 API 服务启动失败 / 网络异常',
  '',
  runUrl ? `查看日志: ${runUrl}` : '',
].filter(Boolean).join('\n')

try {
  const r = await sendNotify(title, content)
  if (r && r.configured) {
    console.log(`失败通知已发送: ${r.success} 成功 / ${r.fail} 失败`)
  } else {
    console.log('未配置任何通知渠道，失败通知无法送达')
  }
} catch (e) {
  // 兜底通知自身失败不能影响 job 的失败判定
  console.log('失败通知发送异常:', e.message)
}
