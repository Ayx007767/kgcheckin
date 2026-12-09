import { execFileSync } from "child_process";

/**
 * 取用于写入 secret 的令牌（PAT 或 GH_TOKEN 优先用 GH_TOKEN）。
 * @returns {string}
 */
function getWriteToken() {
  return process.env.GH_TOKEN || process.env.PAT || "";
}

function hasSecretWriteToken() {
  return Boolean(getWriteToken());
}

/**
 * 开工前校验令牌是否真的能写入本仓库的 Actions Secret。
 *
 * 背景：原实现直接调 `gh secret set`，当仓库里的 PAT 失效时，gh 会报
 * 「failed to fetch public key: HTTP 401: Bad credentials」，而调用方只是
 * catch 住打印一行红字就继续走 —— 流程照样显示「登录成功」，但新 token
 * 根本没落库。用户以为登录好了，实际 token 被丢弃，下次签到继续用旧的
 * 失效 token，于是出现「连续 17 天签到失败」而没有任何显眼报错。
 *
 * 这里把校验前置，并给出可执行的修复指引。
 *
 * @throws {Error} 鉴权失败或环境不完整时抛出，错误信息含具体修复步骤
 */
function assertSecretWriteAccess() {
  const repository = process.env.GITHUB_REPOSITORY;
  const token = getWriteToken();

  if (!repository) {
    throw new Error("GITHUB_REPOSITORY 未配置，无法定位目标仓库");
  }
  if (!token) {
    throw new Error(
      "PAT/GH_TOKEN 未配置，无法写入 secret。请在仓库 Settings → Secrets and variables " +
      "→ Actions 中添加 PAT（对本仓库有 Secrets:write 权限）。"
    );
  }

  try {
    execFileSync("gh", ["api", `repos/${repository}/actions/secrets/public-key`], {
      encoding: "utf8",
      env: {
        ...process.env,
        GH_TOKEN: token,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (e) {
    const detail = String(e?.stderr || e?.message || e).trim();
    throw new Error(
      `PAT 鉴权失败，无法写入 secret（仓库 ${repository}）：${detail}\n` +
      `修复：重新生成一个 fine-grained PAT，勾选本仓库并授予 Secrets:write 权限，` +
      `然后更新仓库 Secret PAT。`
    );
  }
}

/**
 * 写入（或覆盖）仓库 Secret。
 * @param {string} name Secret 名称
 * @param {string} value Secret 值
 */
function setRepoSecret(name, value) {
  const repository = process.env.GITHUB_REPOSITORY;
  const token = getWriteToken();

  if (!repository) {
    throw new Error("GITHUB_REPOSITORY 未配置");
  }
  if (!token) {
    throw new Error("PAT/GH_TOKEN 未配置");
  }

  execFileSync("gh", ["secret", "set", name, "--repo", repository], {
    input: value,
    encoding: "utf8",
    env: {
      ...process.env,
      GH_TOKEN: token,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export { assertSecretWriteAccess, hasSecretWriteToken, setRepoSecret };
