/**
 * 本地回归测试：验证 token 失效自愈链路（不触网，纯逻辑注入）。
 *
 * 覆盖场景：
 *  1) /login/token 续期成功 → token 被更新
 *  2) /login/token 续期失败 → 返回 false，交由上层判定需重新登录
 *  3) 续期返回同一 token → 视为仍然有效，不误标记
 *  4) 续期接口抛异常 → 捕获并返回 false
 *  5) secret 写入失败 → 整个流程失败（不再静默成功）
 *  6) githubSecrets 提供前置鉴权
 *  7) QR 工作流含 PAT 预检，且早于生成二维码
 *  8) main.js 失效分支调用 refreshUserToken 并标记 needRefresh
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname)
const results = []

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => results.push(['PASS', name]))
    .catch((e) => results.push(['FAIL', name + ' -> ' + e.message]))
}

// 从 main.js 里抽取 refreshUserToken，改写成可注入依赖的版本
function makeRefresh(sendImpl) {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
  const start = mainSrc.indexOf('async function refreshUserToken')
  const end = mainSrc.indexOf('\n}\n', start) + 2
  const body = mainSrc.slice(start, end).replace('async function refreshUserToken', 'async function refreshUserToken')
  const fn = new Function(
    'send', 'printGreen', 'printYellow', 'maskIdentifier', 'summarizeResponse',
    body + '\nreturn refreshUserToken;'
  )
  return fn(sendImpl, () => {}, () => {}, (v) => String(v), (r) => r)
}

function mockSend(script) {
  return async (pathStr) => {
    for (const [match, resp] of script) {
      if (pathStr.startsWith(match)) return resp
    }
    return { status: 0 }
  }
}

async function main() {
  console.log('=== kgcheckin token 自愈回归测试 ===\n')

  await check('场景1: 20018 后自动续期成功并更新 token', async () => {
    const user = { userid: '2550000000000016', token: 'OLD' }
    const calls = []
    const refresh = makeRefresh(async (p) => {
      calls.push(p.split('?')[0])
      if (p.startsWith('/login/token')) return { status: 1, data: { token: 'NEW' } }
      return { status: 0, error_code: 20018 }
    })
    const ok = await refresh(user)
    assert.equal(ok, true, '应返回续期成功')
    assert.equal(user.token, 'NEW', 'token 应被更新为 NEW')
    assert.ok(calls.includes('/login/token'), '应调用了 /login/token')
  })

  await check('场景2: 续期失败时返回 false（交由上层判定需重新登录）', async () => {
    const user = { userid: '2550000000000016', token: 'DEAD' }
    const refresh = makeRefresh(mockSend([['/login/token', { status: 0, error_code: 20018 }]]))
    const ok = await refresh(user)
    assert.equal(ok, false, '应返回 false')
    assert.equal(user.token, 'DEAD', '失败时不应篡改 token')
  })

  await check('场景3: 续期返回同一 token 时视为有效（不改 token）', async () => {
    const user = { userid: '2550000000000016', token: 'SAME' }
    const refresh = makeRefresh(mockSend([['/login/token', { status: 1, data: { token: 'SAME' } }]]))
    const ok = await refresh(user)
    assert.equal(ok, true, '应视为成功')
    assert.equal(user.token, 'SAME', 'token 不应变化')
  })

  await check('场景4: 续期抛异常时不抛出、返回 false', async () => {
    const user = { userid: '2550000000000016', token: 'X' }
    const refresh = makeRefresh(async () => { throw new Error('network down') })
    const ok = await refresh(user)
    assert.equal(ok, false, '应捕获异常并返回 false')
  })

  await check('场景5: secret 写入失败会抛出异常（不再静默成功）', () => {
    const src = fs.readFileSync(path.join(ROOT, 'utils', 'userinfo.js'), 'utf8')
    const saveFn = src.slice(src.indexOf('function saveUserinfo'))
    assert.ok(saveFn.includes('throw error'), 'saveUserinfo 应在写入失败时 throw')
    assert.ok(saveFn.includes('throw new Error'), '无 PAT 分支也应 throw')
  })

  await check('场景6: githubSecrets 暴露 assertSecretWriteAccess', () => {
    const gs = fs.readFileSync(path.join(ROOT, 'utils', 'githubSecrets.js'), 'utf8')
    assert.ok(gs.includes('export { assertSecretWriteAccess'), '应导出 assertSecretWriteAccess')
    assert.ok(gs.includes('actions/secrets/public-key'), '应调用 public-key 校验端点')
  })

  await check('场景7: 二维码登录在扫码轮询前做 PAT 预检', () => {
    const qr = fs.readFileSync(path.join(ROOT, 'qrcodeLogin.js'), 'utf8')
    assert.ok(qr.includes('assertSecretWriteAccess'), 'qrcodeLogin 应做 PAT 预检')
    const waitIdx = qr.indexOf('async function waitMode')
    const preIdx = qr.indexOf('assertSecretWriteAccess()', waitIdx)
    const pollIdx = qr.indexOf('/login/qr/check', waitIdx)
    assert.ok(preIdx > waitIdx && preIdx < pollIdx, 'waitMode 的预检应在轮询扫码之前')
    const pl = fs.readFileSync(path.join(ROOT, 'phoneLogin.js'), 'utf8')
    assert.ok(pl.includes('assertSecretWriteAccess'), 'phoneLogin 也应做 PAT 预检')
  })

  await check('场景8: main.js 失效分支调用 refreshUserToken 并标记 needRefresh', () => {
    const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
    assert.ok(mainSrc.includes('refreshUserToken(user)'), '应调用 refreshUserToken')
    const idxRefresh = mainSrc.indexOf('refreshUserToken(user)')
    const idxNeed = mainSrc.indexOf('needRefresh = true', idxRefresh)
    assert.ok(idxNeed > idxRefresh, 'needRefresh 标记应出现在续期之后')
  })

  await check('场景9: 续期失败时给出「需重新登录」的可执行指引', () => {
    const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
    assert.ok(mainSrc.includes('二维码登录'), '应在失效分支提示用二维码登录重新登录')
    assert.ok(mainSrc.includes('需要重新登录'), '应明确提示需要重新登录')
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
