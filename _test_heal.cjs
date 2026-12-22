/*
回归测试 v2：覆盖本轮审计发现的问题。
运行：node _test_heal.cjs
*/
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname)
const results = []

function check(name, fn) {
  return Promise.resolve().then(fn)
    .then(() => results.push(['PASS', name]))
    .catch((e) => results.push(['FAIL', name + ' -> ' + e.message]))
}

// 抽取 main.js 中的纯函数做行为测试。
// 注意必须用 AsyncFunction：refreshUserToken 是 async 函数，内部有 await。
function loadMainFns(names) {
  const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
  const parts = []
  for (const n of names) {
    // 注意：必须先找 `async function`，再找 `function`。
    // 否则 indexOf('function refreshUserToken(') 会命中
    // 'async function refreshUserToken(' 的子串位置，把 async 前缀截掉，
    // 导致函数体里的 await 变成语法错误。
    const asyncIdx = src.indexOf(`async function ${n}(`)
    const syncIdx = src.indexOf(`function ${n}(`)
    const start = asyncIdx >= 0 ? asyncIdx : syncIdx
    assert.ok(start >= 0, `找不到函数 ${n}`)
    let depth = 0, i = src.indexOf('{', start), end = -1
    for (; i < src.length; i++) {
      if (src[i] === '{') depth++
      else if (src[i] === '}') { depth--; if (depth === 0) { end = i + 1; break } }
    }
    assert.ok(end > 0, `无法确定 ${n} 的边界`)
    parts.push(src.slice(start, end))
  }
  const body = parts.join('\n') + '\nreturn { ' + names.join(', ') + ' };'
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  return new AsyncFunction(
    'send', 'printGreen', 'printYellow', 'printRed', 'printMagenta', 'printBlue',
    'maskIdentifier', 'maskDisplayName', 'summarizeResponse',
    body
  )
}

const mkFns = async (sendImpl) => loadMainFns(['isLoginExpired', 'refreshUserToken', 'assertUserinfoValid', 'isAccountAlreadyDone'])(
  sendImpl,
  () => {}, () => {}, () => {}, () => {}, () => {},
  (v) => String(v), (v) => String(v), (r) => r
)

async function main() {
  console.log('=== kgcheckin 回归测试 v2 ===\n')

  // ---------- isLoginExpired：只在 20017/20018 才判失效 ----------
  await check('isLoginExpired: 20018 判为失效', async () => {
    const { isLoginExpired } = await mkFns(async () => ({}))
    assert.equal(isLoginExpired({ status: 0, error_code: 20018 }), true)
    assert.equal(isLoginExpired({ status: 0, error_code: 20017 }), true)
  })

  await check('isLoginExpired: 网关 5xx / 无 error_code 不算失效', async () => {
    const { isLoginExpired } = await mkFns(async () => ({}))
    assert.equal(isLoginExpired({ status: 0, msg: 'Request failed', httpStatus: 502 }), false)
    assert.equal(isLoginExpired({ status: 0, error_code: 51002 }), false)
    assert.equal(isLoginExpired(undefined), false)
    assert.equal(isLoginExpired(null), false)
  })

  // ---------- refreshUserToken 三态 ----------
  await check('refreshUserToken: 换到新 token -> rotated', async () => {
    const { refreshUserToken } = await mkFns(async () => ({ status: 1, data: { token: 'NEW', userid: 'u1' } }))
    const user = { userid: 'u1', token: 'OLD' }
    const r = await refreshUserToken(user)
    assert.equal(r, 'rotated')
    assert.equal(user.token, 'NEW')
  })

  await check('refreshUserToken: 返回同一 token -> stillValid（不应写 secret）', async () => {
    const { refreshUserToken } = await mkFns(async () => ({ status: 1, data: { token: 'SAME', userid: 'u1' } }))
    const user = { userid: 'u1', token: 'SAME' }
    assert.equal(await refreshUserToken(user), 'stillValid')
    assert.equal(user.token, 'SAME')
  })

  await check('refreshUserToken: status=1 但没有 token -> failed，且不污染 user.token', async () => {
    const { refreshUserToken } = await mkFns(async () => ({ status: 1, data: {} }))
    const user = { userid: 'u1', token: 'GOOD' }
    assert.equal(await refreshUserToken(user), 'failed')
    assert.equal(user.token, 'GOOD', 'token 必须保持不变')
  })

  await check('refreshUserToken: token 是空字符串 -> failed', async () => {
    const { refreshUserToken } = await mkFns(async () => ({ status: 1, data: { token: '' } }))
    const user = { userid: 'u1', token: 'GOOD' }
    assert.equal(await refreshUserToken(user), 'failed')
    assert.equal(user.token, 'GOOD')
  })

  await check('refreshUserToken: 返回的 userid 与原账号不符 -> 拒绝采用', async () => {
    const { refreshUserToken } = await mkFns(async () => ({ status: 1, data: { token: 'OTHER', userid: 'u2' } }))
    const user = { userid: 'u1', token: 'MINE' }
    assert.equal(await refreshUserToken(user), 'failed')
    assert.equal(user.token, 'MINE', '不能把别人的 token 写进本账号')
  })

  await check('refreshUserToken: 抛异常 -> failed', async () => {
    const { refreshUserToken } = await mkFns(async () => { throw new Error('net down') })
    assert.equal(await refreshUserToken({ userid: 'u1', token: 'T' }), 'failed')
  })

  // ---------- assertUserinfoValid ----------
  await check('assertUserinfoValid: 空数组要报错（堵住假成功）', async () => {
    const { assertUserinfoValid } = await mkFns(async () => ({}))
    assert.throws(() => assertUserinfoValid([]), /为空/)
  })

  await check('assertUserinfoValid: 非数组要报错', async () => {
    const { assertUserinfoValid } = await mkFns(async () => ({}))
    assert.throws(() => assertUserinfoValid({}), /不是数组/)
  })

  await check('assertUserinfoValid: 缺 token 要报错', async () => {
    const { assertUserinfoValid } = await mkFns(async () => ({}))
    assert.throws(() => assertUserinfoValid([{ userid: 'u1' }]), /缺少/)
    assert.throws(() => assertUserinfoValid([{ userid: 'u1', token: '' }]), /缺少/)
  })

  await check('assertUserinfoValid: 正常账号通过', async () => {
    const { assertUserinfoValid } = await mkFns(async () => ({}))
    assertUserinfoValid([{ userid: 'u1', token: 'abc' }])
  })

  // ---------- isAccountAlreadyDone：同日重复触发判定 ----------
  await check('isAccountAlreadyDone: 今日已领取 + 首次 VIP 即额度用光 -> 重复触发', async () => {
    const { isAccountAlreadyDone } = await mkFns(async () => ({}))
    assert.equal(isAccountAlreadyDone('今日已领取', 0, 'quota'), true)
  })

  await check('isAccountAlreadyDone: 有领取成功/出错/听歌成功都不算重复', async () => {
    const { isAccountAlreadyDone } = await mkFns(async () => ({}))
    assert.equal(isAccountAlreadyDone('成功', 0, 'quota'), false)
    assert.equal(isAccountAlreadyDone('今日已领取', 1, 'quota'), false)
    assert.equal(isAccountAlreadyDone('今日已领取', 0, 'error'), false)
    assert.equal(isAccountAlreadyDone('今日已领取', 0, 'done'), false)
  })

  // ---------- 源码级断言：确保关键修复没有被回退 ----------
  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
  const notifySrc = fs.readFileSync(path.join(ROOT, 'utils', 'notify.js'), 'utf8')
  const utilsSrc = fs.readFileSync(path.join(ROOT, 'utils', 'utils.js'), 'utf8')
  const qrSrc = fs.readFileSync(path.join(ROOT, 'qrcodeLogin.js'), 'utf8')
  const uiSrc = fs.readFileSync(path.join(ROOT, 'utils', 'userinfo.js'), 'utf8')

  await check('main: 周日刷新复用 refreshUserToken（不再自己判 status）', () => {
    const idx = mainSrc.indexOf('if (isSunday)')
    const seg = mainSrc.slice(idx, idx + 400)
    assert.ok(seg.includes('refreshUserToken'), '周日段应调用 refreshUserToken')
    assert.ok(!/refreshToken\.data\.token/.test(mainSrc), '不应再有直接赋值旧写法')
  })

  await check('main: 统计口径分母固定为 8 且带中断说明', () => {
    assert.ok(mainSrc.includes('CLAIM_TARGET'))
    assert.ok(mainSrc.includes('今日额度已用尽'))
    assert.ok(mainSrc.includes('次报错后中断'))
    assert.ok(!mainSrc.includes('claimTotal'), '旧的 claimTotal 口径应已移除')
  })

  await check('main: 中断算异常，不再用 claimCount>0 判成功', () => {
    assert.ok(mainSrc.includes("claimBreakReason === 'error'"), '应按中断原因判状态')
  })

  await check('main: 无 PAT 时续期不入库 -> 计入失败', () => {
    assert.ok(mainSrc.includes('未能写回 secret'), '无 PAT 应报错而非静默继续')
  })

  await check('main: 重登提示改为 append_user 选「是」', () => {
    assert.ok(mainSrc.includes('append_user 选「是」'), '多账号场景不能提示选「否」')
    assert.ok(!mainSrc.includes('append_user 选「否」'))
  })

  await check('notify: 5 个渠道解析业务码，不再只看 resp.ok', () => {
    assert.ok(notifySrc.includes('checkBusinessOk'))
    for (const k of ['wecom', 'feishu', 'yunhu', 'serverchan', 'pushplus']) {
      assert.ok(notifySrc.includes(`'${k}'`), `缺少 ${k} 的业务码判定`)
    }
  })

  await check('notify: 无渠道不再静默，返回 configured=false', () => {
    assert.ok(notifySrc.includes('configured: false'))
  })

  await check('notify: 全部渠道失败可被上层识别', () => {
    assert.ok(notifySrc.includes('failedNames'))
    assert.ok(mainSrc.includes('全部'), 'main 应识别全失败')
  })

  await check('notify: 渠道调用带超时', () => {
    assert.ok(notifySrc.includes('withTimeout'))
    assert.ok(notifySrc.includes('NOTIFY_TIMEOUT_MS'))
  })

  await check('SMTP: 缺配置时给出明确的车载缺失项', () => {
    assert.ok(notifySrc.includes('邮箱通知缺少配置'), '应校验缺配置')
    assert.ok(notifySrc.includes('MAIL_HOST') && notifySrc.includes('MAIL_TO'), '应列出缺失变量名')
  })

  await check('SMTP: 响应码 NaN 不再绕过失败判断', () => {
    assert.ok(notifySrc.includes('Number.isNaN(code)'), '非标准响应行应跳过而非当成功')
  })

  await check('SMTP: 超时预算可配置且按阶段重置', () => {
    assert.ok(notifySrc.includes('MAIL_TIMEOUT_MS'), '超时应可配置')
    assert.ok(notifySrc.includes('resetTimer'), '每个阶段应重置计时')
    // 旧的 15 秒硬编码总超时应已移除
    assert.ok(!notifySrc.includes("}, 15000)"), '不应再有 15 秒硬编码 SMTP 超时')
  })

  await check('utils: 非 JSON 响应保留原文且不重试', () => {
    assert.ok(utilsSrc.includes('noRetry'))
    assert.ok(utilsSrc.includes('本地 API 返回非 JSON'))
  })

  await check('qrcode: 扫码超时/未成功 -> 抛错（不再 exit 0）', () => {
    assert.ok(qrSrc.includes('扫码登录未完成'))
    assert.ok(qrSrc.includes('部分账号未登录成功'))
    assert.ok(qrSrc.includes('接口异常'))
  })

  await check('qrcode: 校验 userid/token 后才宣布登录成功', () => {
    const idx = qrSrc.indexOf('case 4:')
    const seg = qrSrc.slice(idx, idx + 700)
    assert.ok(seg.includes('无效 userid/token') || seg.includes('未拿到有效'))
  })

  await check('userinfo: upsertUser 拒绝脏账号', () => {
    assert.ok(uiSrc.includes('缺少 userid'))
    assert.ok(uiSrc.includes('缺少有效 token'))
  })

  await check('workflow: cron 为北京 00:35 / 01:35 两个凌晨兜底时段', () => {
    const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', '签到.yml'), 'utf8')
    const entries = [...wf.matchAll(/- cron:\s*["']([^"']+)["']\s*\n\s*timezone:\s*["']([^"']+)["']/g)]
      .map(m => ({ cron: m[1].trim(), tz: m[2].trim() }))
    assert.equal(entries.length, 2, `应有 2 个带 timezone 的 cron，实际: ${JSON.stringify(entries)}`)
    assert.deepEqual(entries.map(e => e.cron), ['35 0 * * *', '35 1 * * *'])
    assert.ok(entries.every(e => e.tz === 'Asia/Shanghai'), '时区应显式指定 Asia/Shanghai')
    // 旧配置：北京 07:30 的 UTC 写法 / 字面写法都容易让延迟跨天，不应再出现
    assert.ok(!wf.includes('30 23 * * *'), '不应再保留旧的 07:30 定时')
    assert.ok(!wf.includes('30 7 * * *'), '不能填北京 07:30 字面值（会变成北京 15:30 运行）')
  })

  await check('main: 全部账号均已领取时跳过重复通知，异常时不静默', () => {
    assert.ok(mainSrc.includes('isAccountAlreadyDone'), '应有重复触发判定')
    assert.ok(mainSrc.includes('allAlreadyDone'), '应检测全部账号已领取')
    assert.ok(mainSrc.includes('跳过重复通知'), '应跳过重复通知')
    const idx = mainSrc.indexOf('const allAlreadyDone')
    const seg = mainSrc.slice(idx, idx + 260)
    assert.ok(seg.includes('!hasError') && seg.includes('!secretError'), '异常时不能静默')
  })

  await check('main: 时区显式钉死 Asia/Shanghai，不依赖 runner 本机时区', () => {
    assert.ok(mainSrc.includes("timeZone: 'Asia/Shanghai'"), '应显式指定上海时区')
    // 旧的「+8 小时后用本地 getDate()」写法应已移除
    assert.ok(!mainSrc.includes('8 * 60 * 60 * 1000'), '不应再用时间戳 +8 小时补偿')
    assert.ok(!mainSrc.includes('today.getDay()'), '星期判定不应依赖本地时区')
    assert.ok(mainSrc.includes('isSunday'), '应使用显式计算的 isSunday')
  })

  await check('workflow: 有并发互斥，避免重叠运行重复领取', () => {
    const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', '签到.yml'), 'utf8')
    assert.ok(/concurrency:/.test(wf), '缺少 concurrency')
    assert.ok(/cancel-in-progress:\s*false/.test(wf), '不应打断正在跑的签到（否则丢 token 写回）')
  })

  await check('workflow: 有失败兜底通知步骤', () => {
    const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', '签到.yml'), 'utf8')
    assert.ok(wf.includes('失败兜底通知'), '缺少失败兜底通知步骤')
    assert.ok(/if:\s*\$\{\{\s*failure\(\)\s*\}\}/.test(wf), '兜底通知应在 failure() 时触发')
    assert.ok(wf.includes('notifyFailure.js'), '应调用 notifyFailure.js')
  })

  await check('notifyFailure: 独立于主流程，仅依赖邮箱变量', () => {
    const src = fs.readFileSync(path.join(ROOT, 'notifyFailure.js'), 'utf8')
    assert.ok(src.includes('sendNotify'), '应复用 sendNotify')
    assert.ok(src.includes('sendNotify'), '应发通知')
    // 兜底通知自身失败不能影响 job 的失败判定 -> 必须 try/catch 兜住
    assert.ok(/try\s*\{/.test(src) && /catch/.test(src), '自身异常要兜住，不能掩盖原失败')
  })

  await check('workflow: actions 全部升级到 Node.js 24 版本', () => {
    const dir = path.join(ROOT, '.github', 'workflows')
    const expected = {
      'actions/checkout': 'v7',
      'actions/setup-node': 'v7',
      'actions/cache': 'v6',
      'actions/upload-artifact': 'v7'
    }
    const used = []
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.yml'))) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8')
      for (const m of src.matchAll(/uses:\s*(actions\/[\w-]+)@([\w.]+)/g)) {
        used.push({ file: f, name: m[1], ver: m[2] })
      }
    }
    assert.ok(used.length > 0, '找不到 action 引用')
    for (const u of used) {
      assert.ok(expected[u.name], `${u.file} 使用了未登记版本的 action: ${u.name}@${u.ver}`)
      assert.equal(u.ver, expected[u.name], `${u.file} 的 ${u.name} 应为 ${expected[u.name]}（Node.js 24），实际 ${u.ver}`)
    }
  })

  console.log()
  let failed = 0
  for (const [st, name] of results) {
    console.log(`  [${st}] ${name}`)
    if (st === 'FAIL') failed++
  }
  console.log(`\n结果: ${results.length - failed}/${results.length} 通过`)
  process.exit(failed ? 1 : 0)
}

main()
