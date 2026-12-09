/**
 * 用户信息管理工具
 * 提供登录脚本共享的用户信息更新与保存逻辑
 */

import { printBlue, printGreen, printRed, printYellow } from './colorOut.js'
import { assertSecretWriteAccess, hasSecretWriteToken, setRepoSecret } from './githubSecrets.js'
import { maskIdentifier, sanitizeForLog, shouldPrintSensitiveValue } from './safeLog.js'

/**
 * 将登录用户信息更新或追加到 userinfo 数组中
 * @param {Array} userinfo - 用户信息数组
 * @param {{ userid: string, token: string }} loginUser - 新登录的用户
 * @param {boolean} append - 是否追加模式（已存在则更新，否则添加）
 */
function upsertUser(userinfo, loginUser, append) {
  // 校验：userid/token 任一缺失都会写出脏账号，
  // 后续 'token=' + undefined 必然 20018，且 JSON 序列化会丢掉 token 键。
  if (!loginUser || !loginUser.userid) {
    throw new Error('登录结果缺少 userid，已中止保存')
  }
  if (typeof loginUser.token !== 'string' || loginUser.token.length === 0) {
    throw new Error('登录结果缺少有效 token，已中止保存')
  }
  if (append) {
    for (const user of userinfo) {
      if (user.userid == loginUser.userid) {
        printYellow(`userid: ${maskIdentifier(user.userid)} 此账号已存在, 仅更新登录信息`)
        user.token = loginUser.token
        return
      }
    }
  }
  userinfo.push({ userid: loginUser.userid, token: loginUser.token })
}

/**
 * 保存 userinfo 到 GitHub Secret，失败时降级为日志输出
 *
 * 关键行为：写入失败会抛出异常让整个流程失败。
 * 原实现在写入失败时只打印一行红字然后返回成功，导致工作流显示「登录成功」
 * 但新 token 根本没进 secret，用户以为登录好了，实际下次签到仍用旧的失效
 * token —— 表现为连续多日签到失败却毫无显眼报错。写入失败必须让流程失败。
 *
 * @param {Array} userinfo - 用户信息数组
 * @throws {Error} secret 写入失败时抛出
 */
function saveUserinfo(userinfo) {
  if (!userinfo.length) {
    printYellow('本次没有账号需要保存（未成功登录任何账号）')
    return
  }

  const userinfoJSON = JSON.stringify(userinfo)

  if (hasSecretWriteToken()) {
    try {
      // 先校验 PAT 能否写入本仓库，避免到 set 阶段才报一个含糊的 401
      assertSecretWriteAccess()
      setRepoSecret('USERINFO', userinfoJSON)
      printGreen('secret <USERINFO> 更改成功')
    } catch (error) {
      printRed('自动写入 secret <USERINFO> 出错')
      console.dir(sanitizeForLog({ message: error.message }), { depth: null })
      printUserinfoFallback(userinfoJSON)
      throw error
    }
  } else {
    printYellow('PAT/GH_TOKEN 未配置，无法自动写入 secret <USERINFO>')
    printUserinfoFallback(userinfoJSON)
    throw new Error(
      'PAT/GH_TOKEN 未配置，登录信息未能保存。请在仓库 Settings → Secrets and variables ' +
      '→ Actions 中添加 PAT（对本仓库有 Secrets:write 权限）后重新登录。'
    )
  }
}

/**
 * 降级方案：按配置决定是否在日志中输出 USERINFO
 */
function printUserinfoFallback(userinfoJSON) {
  if (shouldPrintSensitiveValue()) {
    printGreen('登录信息如下，把它添加到secret USERINFO 即可')
    printYellow('注意：日志包含登录 token，请用完后删除 Actions 日志')
    printBlue(userinfoJSON)
  } else {
    printYellow('为避免泄露 token，默认不在日志输出 USERINFO')
    printYellow('如必须手动复制，请重新运行并将 print_userinfo 选择为 是')
  }
}

export { upsertUser, saveUserinfo }
