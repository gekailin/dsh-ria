# 有事，找阿汐
**Just ask for Ria.**

![阿汐站在玻璃中庭里，手里提着一盏灯](docs/hero.jpg)

阿汐（Ria）是 DSH Web 插件 dsh-ria 里的常驻管家：您把事说清楚，她拆成一张张带验收标准的活儿，派给合适的 executor，盯到收尾，再把结果和卡点带回来。她不替 executor 写代码，也不要求您记命令——您只管对她说人话。

> 当前只有唯一架构：Chat 面对您，Advisor 拆解，Router 记录状态，Executor 执行。旧版单会话 Ria 已移除，不再支持 `{ v2: false }`。
>
> 工具命名：所有角色工具统一使用 `ria_` 前缀。配置与回报工具现为 `ria_chat_executor_config` / `ria_executor_report`；旧名（`chat_*`/`chatbot_*`、`ticket_*`、`sage_*`、`lesson_*`、`ria_chat_worker_config`、`ria_worker_report`、`worker_report`、`session_*`）保留为 deprecated 别名，调用时会 warn。**暂不删除**：operation-events 仍有 worker_report 50、sage_write 24、ria_worker_report 14、sage_read 4 次实际调用；等连续一版无 `tool.alias_warn` 新增后再移除。
>
> 需要审批的操作走 DSH 原生审批界面；Chat 仅在用户明确要求时可用 `ria_chat_grant` 调整任意顶层会话的 sandbox/approval：纯降权永久生效；同一 grant 同时含降权和提权时，TTL 到期、ticket 结束或重启只自动恢复提权字段，降权保留。旧版单会话 Ria 已移除。

## 你可以对她说

- **「阿汐，接管全部工作区」**
  - 「接管“ticket-system”、“memory-manager”工作区」
  - 「接管“阿程”、“阿文”会话」

  <sub>她会把对应工作区或会话纳入接管，作为可调度的执行者统一派活、盯进度，并在完成或卡住时汇报。</sub>

- **「做一个日志脱敏工具」**
  - 「调研一下本地向量检索方案」
  - 「跑一下缓存命中率对比实验」
  - 「让阿程做一下工单导出功能」

  <sub>她会把需求拆成带验收标准的工单，选合适的执行者（或按指定派给阿程，必要时新建执行者）去跑，盯到收尾后把结论和卡点带回来。</sub>

- **「先做接口鉴权重构，测试通过后接着做限流中间件，最后让阿测跑一遍回归测试」**

  <sub>她会拆成有先后依赖的多张工单，前一步通过验收后才自动推进下一步，并把上一步的上下文和产出带给下一棒。</sub>

- **「关注“阿测”会话」**

  <sub>她只旁听不派活，盯着阿测的进展，等跑完、卡住或需要你拍板时第一时间提醒你。</sub>

- **「取关 sandbox-test 工作区」**
  - 「取关“阿程”、“阿测”」
  - 「取关全部会话」

  <sub>她会把对应工作区或会话移出接管与关注列表，不再替你盯它们的动态，也不会再往里面派活。</sub>

- **「以后我单发一个“s”给你时，你把当前工单、执行者状态告诉我」**
  - 「memory-manager 项目的 code review 任务都派给新建的执行者，模型用 deepseek v4 pro (max)，做完 review 后归档」
  - 「ticket-system 项目的文档工作都交给阿文」

  <sub>她会把你的快捷口令、项目分工以及模型和归档规则记进长期记忆，之后遇到对应指令或同类任务直接照办，不用再重复交代。</sub>

## 她记得住，也会复盘

你随口提过的偏好——比如「回复先给结论」「周五下午别排上线」——她会记下来，下次不用再交代。相处越久，她越熟悉你的说话习惯，也越清楚你手头在做的事。

每隔一段时间，她还会回头看看自己经手的会话：哪里判断错了、哪里让你多等了一步，把教训记到自己的记忆里，下一次换一种做法。反复出现的问题，她会整理成建议交给 dsh-ria 的开发者。

## 手机也可以指挥阿汐

人在外面，打开微信给阿汐发一句「把登录页的验证码换成滑块，今天上线」，她就会接住这件事，安排给干活的会话，盯到有结果，再把结果和卡点回到微信里。

不用开电脑，也不用记命令；在微信里跟她说话，和坐在电脑前一样。

## 审批不用你一直盯着

干活的会话要动文件、跑命令时，宿主会先问一句权限。默认交给阿汐先判断：只读、跑测试这类低风险操作，她直接放行这一次；写文件、拿不准的操作，她会在 2 分钟内决定，并把理由记进审计；联网、删除、动系统目录或密钥这类高风险操作，她不会自己点头，要么转回你确认，要么直接拒绝。

如果她 2 分钟内没判断完，或者转回你时没有可用的审批界面，这次请求都按拒绝处理，你会收到一条通知——不会一直挂着。她只能放行「这一次」，不会替你改长期权限；确实要调整，得你明确说，再走 `ria_chat_grant`（降权可永久，提权必须带 TTL）。

设置页可以关掉「审批自动代批」，回退成宿主原生的审批弹窗。

## 安装

~~~bash
dsh plugin --profile web add github:gekailin/dsh-ria
~~~

重启 dsh web 生效。

若 `dsh plugin` 报 pnpm store 不可写，进入 `~/.dsh/profiles/web` 执行 `pnpm add --ignore-scripts github:gekailin/dsh-ria`；github: 简写解析不稳时改用 `git+https://github.com/gekailin/dsh-ria.git`。`--ignore-scripts` 会跳过 `prepare`，装完需在包目录补一次 `npm run build`。本地改代码调试才用 `file:` 路径：`dsh plugin --profile web add file:$PWD`。

## 开发

源码是 `lib/**/*.ts`，插件实际运行的是构建产物 `dist/`。宿主从 `node_modules` 加载插件时 Node 不做类型剥离，所以仓库不能直接以 `.ts` 运行。

- `npm run build`：`tsc` 编译到 `dist/`，并把浏览器端 `lib/client.js` 复制为 `dist/client.js`
- `npm run typecheck`：类型检查（存量模块暂时以 `// @ts-nocheck` 通过，见 TODO）
- `npm test`：先 build，再跑全部测试
- 本地 `file:` 安装不会自动构建；改完源码先 `npm run build`，再重启 dsh web

## 致谢

感谢 dsh（DeepSeek Harness）框架：阿汐运行在它之上，插件形态、会话和审批能力都来自它。

也感谢 dsh superagent 原型的启发——出站通知的 outbox（先落盘、失败重试、幂等投递）、结构化 attention，以及「状态先落定，再想办法送达」的思路。本项目与 superagent 没有官方关联或背书。

## License

Apache License 2.0，见 [LICENSE](LICENSE)。
