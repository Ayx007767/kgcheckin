# 酷狗签到

GitHub Actions 实现 `酷狗概念VIP` 自动签到，每天领取总计 `两天酷狗概念VIP`

登录后即可使用，目前提供二维码登录(推荐)和手机号登录(一个手机号绑定多个账号无法登录，见 [多账号登录问题](https://github.com/MakcRe/KuGouMusicApi/issues/51))

## 免责声明

> [!important]
>
> 1. 本项目仅供学习使用，请尊重版权，请勿利用此项目从事商业行为及非法用途!
> 2. 使用本项目的过程中可能会产生版权数据。对于这些版权数据，本项目不拥有它们的所有权。为了避免侵权，使用者务必在 24小时内清除使用本项目的过程中所产生的版权数据。
> 3. 由于使用本项目产生的包括由于本协议或由于使用或无法使用本项目而引起的任何性质的任何直接、间接、特殊、偶然或结果性损害（包括但不限于因商誉损失、停工、计算机故障或故障引起的损害赔偿，或任何及所有其他商业损害或损失）由使用者负责。
> 4. **禁止在违反当地法律法规的情况下使用本项目。** 对于使用者在明知或不知当地法律法规不允许的情况下使用本项目所造成的任何违法违规行为由使用者承担，本项目不承担由此造成的任何直接、间接、特殊、偶然或结果性责任。
> 5. 音乐平台不易，请尊重版权，支持正版。
> 6. 本项目仅用于对技术可行性的探索及研究，不接受任何商业（包括但不限于广告等）合作及捐赠。
> 7. 如果官方音乐平台觉得本项目不妥，可联系本项目更改或移除。

## 使用说明

> [!warning]
> 注意事项
>
> 若登录后听歌领取失败，请到APP 活动中心->天天签到领VIP(这个活动新用户好像没有) 查看当日是否已经领取VIP。

1. Fork 本仓库

1. 创建添加令牌
   - **创建令牌**  
     复制下方官网链接，在浏览器中打开

     ```shell
     https://github.com/settings/personal-access-tokens/new
     ```

   - **登录 GitHub 官网**  
     若登陆后未跳转至token生成页，请再次粘贴链接进行访问
   - **在设置页面配置权限**  
      **Token name 备注**：随意填写
      **Expiration (有效期)**：建议自定义有效期，长期无人维护时不要选择过长
      **Repository access (仓库范围)**：只选择当前 fork 的仓库
      **Repository permissions (仓库权限)**：`Metadata` 保持只读，`Secrets` 设置为读写
      ![精细化个人访问令牌权限](imgs/精细化个人访问令牌权限.png)
   - 滑动到底部，点击绿色的 Generate token 保存按钮
   - 复制生成的字符串，回到本仓库添加到`Secret`，变量名 `PAT`，value 为复制的令牌

1. 登录（两种独立的登录方式，任选其一）

   3.1 二维码登录(推荐)

   运行 Actions `二维码登录`，点击 Run → 在运行摘要页面（Summary）查看二维码图片，使用酷狗音乐 APP 扫码并确认登录即可。

   3.2 手机号登录

   添加手机号到 Secret `PHONE`，运行 Actions `手机号登录`，操作步骤选择「发送验证码」获取验证码，把验证码添加到 Secret `CODE`；再次运行 Actions `手机号登录`，操作步骤选择「登录」即可。

1. 启用 Actions `签到`，每天自动签到（默认配置了北京时间 **00:35** 和 **01:35** 两个定时兜底，可在 `签到.yml` 中修改）。启用 Actions `仓库保活` 以保证签到可以长期执行。

   > [!important]
   > **为什么定时改成凌晨 00:35 / 01:35，而不是早上 07:30？**
   >
   > GitHub Actions 托管 runner 的 `schedule` 是「尽力而为」，实测延迟很大：
   > 本仓库 2026-08~12 的定时运行相对设定时刻延迟约 2.6~21.2 小时，这是平台调度排队，
   > 不是 cron 写错。只要延迟跨过北京时间 0 点，这次运行就会把第二天的签到提前做掉，
   > 导致前一天漏签（2026-12-15 的 07:30 任务延迟 17.4 小时到 12-16 00:55 才运行，
   > 把 12-16 的领取次数全部用完，12-15 当天直接漏签）。
   >
   > 把定时贴到 0 点后，按历史最大延迟 21.2 小时计算，00:35 / 01:35 两次触发最晚也会落在
   > 当天 21:47 / 22:47，不会跨天；两次触发互为兜底。当天第一次跑完后，后面的重复触发会识别
   > 「今日已领取 / 次数已用光」并跳过重复通知。实际执行时刻仍会被平台推迟（通常在当天凌晨到傍晚），
   > 但不会再漏天。
   >
   > `签到.yml` 使用 GitHub Actions 的 `timezone: "Asia/Shanghai"` 字段按北京时间定时；
   > 如果你的环境不支持该字段，等价的 UTC 写法是 `35 16 * * *` 和 `35 17 * * *`。
   >
   > 如果必须准点（例如 07:30）运行，内置 `schedule` 做不到，需要用外部定时器
   > （如 cron-job.org / Cloudflare Cron）在目标时间调用本仓库的 `workflow_dispatch` 接口；
   > 外部定时器需要携带一个有 Actions 写权限的 GitHub 令牌（PAT）。
   >
   > 签到代码能正确处理「今日已领取」「次数已用光」，重复运行不会报错。

1. （可选）配置运行结果通知

   在仓库 Settings → Secrets and variables → Actions 中添加对应渠道的 Secret，签到完成后将自动推送结果通知。支持以下渠道（全部可选，配置多个将同时发送）：

   | 通知渠道 | Secret 变量名 | 说明 |
   |---------|-------------|------|
   | 企业微信机器人 | `WECOM_BOT_KEY` | 企业微信群机器人 webhook 的 key |
   | 钉钉机器人 | `DINGTALK_BOT_KEY` | 钉钉机器人 access_token |
   | 钉钉加签 | `DINGTALK_SECRET` | 钉钉机器人加签密钥（可选） |
   | 飞书机器人 | `FEISHU_BOT_KEY` | 飞书自定义机器人 webhook 的 key |
   | 云湖机器人 | `YUNHU_BOT_KEY` | 云湖机器人 webhook 的 key |
   | Server酱 | `SERVERCHAN_SENDKEY` | Server酱 SendKey |
   | PushPlus | `PUSHPLUS_TOKEN` | PushPlus token |
   | PushPlus群组 | `PUSHPLUS_TOPIC` | PushPlus 群组编码（可选） |
   | Telegram | `TG_BOT_TOKEN` | Telegram Bot Token |
   | Telegram | `TG_CHAT_ID` | Telegram 接收消息的 Chat ID |
   | Bark (iOS) | `BARK_KEY` | Bark key 或完整 URL |
   | Bark分组 | `BARK_GROUP` | Bark 消息分组（可选） |
   | Discord | `DISCORD_WEBHOOK` | Discord Webhook 完整 URL |
   | 邮箱 SMTP | `MAIL_HOST` | SMTP 服务器地址（如 `smtp.qq.com`） |
   | 邮箱 SMTP | `MAIL_PORT` | SMTP 端口（默认 465） |
   | 邮箱 SMTP | `MAIL_USER` | 发件邮箱账号 |
   | 邮箱 SMTP | `MAIL_PASS` | 发件邮箱授权码（非登录密码） |
   | 邮箱 SMTP | `MAIL_TO` | 收件邮箱地址 |

   通知内容包含：运行日期、账号数量、成功/失败统计、各账号听歌领取状态、VIP 领取次数、VIP 到期时间、错误信息等。

   > [!important]
   > **强烈建议至少配置一个通知渠道。** 不配的话，签到失败时你**收不到任何提醒**——只能在 Actions 页面看到一次红色叉号。本项目曾因未配通知，连续 17 天签到失败而无人察觉。

   **QQ 邮箱最简配置示例**（5 个 Secret）：

   | Secret 名 | 值 |
   |----------|---|
   | `MAIL_HOST` | `smtp.qq.com` |
   | `MAIL_PORT` | `465` |
   | `MAIL_USER` | 你的 QQ 邮箱，如 `123@qq.com` |
   | `MAIL_PASS` | **16 位授权码**（不是 QQ 登录密码） |
   | `MAIL_TO` | 收件邮箱，可与 `MAIL_USER` 相同 |

   授权码获取：QQ 邮箱 → 设置 → 账号 → 开启「IMAP/SMTP 服务」→ 按提示用手机发短信 → 得到 16 位授权码（只显示一次，请保存）。

   另外，若签到在主流程中途异常（USERINFO 缺失、本地 API 起不来、token 彻底失效），
   工作流末尾有一个 `if: failure()` 的兜底通知步骤，会独立再发一封失败邮件，
   保证「失败必达」。

API源代码来自 [MakcRe/KuGouMusicApi](https://github.com/MakcRe/KuGouMusicApi) ~~图省事直接搬来~~

## 令牌（Token）机制说明

项目中包含两类令牌：

1. **GitHub Personal Access Token (PAT)**：用于自动将酷狗登录信息写入仓库 Secret `USERINFO`，以及每周日自动刷新酷狗登录 Token。

2. **酷狗登录 Token**：存储在 `USERINFO` Secret 中，用于酷狗 API 身份认证。通过登录获取，每周日自动刷新。

## Secret 位置

1. 步骤一
   ![步骤一](./imgs/步骤一.jpg)
1. 步骤二
   ![步骤二](./imgs/步骤二.jpg)
1. 步骤三
   ![步骤三](./imgs/步骤三.jpg)
1. 步骤四
   ![步骤四](./imgs/步骤四.jpg)

## 致谢

- 感谢 [@MakcRe](https://github.com/MakcRe) 提供 API 源代码
- 感谢 [@itfw](https://github.com/itfw) 提供二维码显示问题的解决方案
- 感谢 [@klaas8](https://github.com/klaas8) 提供自动写入secret的方法
