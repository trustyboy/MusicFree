# Repository Guidelines

## 项目结构与模块组织
这是一个基于 React Native/Expo 的开源音乐播放器项目。`src/` 是主要源码目录：`entry/` 负责启动流程，`core/` 放播放、插件、备份、歌单等核心逻辑，`pages/` 放页面，`components/` 放通用 UI，`hooks/`、`utils/`、`types/`、`native/`、`service/` 放支撑代码。静态资源位于 `src/assets/`，原生工程位于 `android/` 和 `ios/`，自动化与生成脚本位于 `.github/` 和 `generator/`。

## 分支与定制原则
`master` 分支视为上游原版，`gf` 分支是本仓库的定制版本。定制功能应尽可能通过注入、包装、配置开关、适配层或独立模块实现，减少对原有核心代码的直接改动，方便后续从 `master` 合并更新。必须修改原代码时，应保持改动集中、边界清晰，并在 PR 或提交说明中写明定制原因。

## gf 分支现有定制改动
当前 `gf` 分支相对 `master` 的主要定制点如下，后续合并上游代码时需要重点关注，并且每次gf分支有新的变动，这边都应该补充：

- WebDAV 缓存优先播放：`src/core/pluginManager/plugin.ts` 在插件解析真实播放源前增加 `checkWebDAVMusic`，按 `标题-歌手` 拼远端文件名。策略：依次 HEAD progressive 常见格式（mp4/mp3/m4a/aac/flac/ogg/opus/wav/…）直链 → 再 HEAD `.m4s`；m4s 复用/生成本地 DASH MPD（`pathConst.webdavMpdPath`，按 Content-Length 参与缓存键），以 `type: 'dash'` 交给 RNTP。假 mp4 不做兼容。该逻辑含私有服务地址，后续宜抽配置。
- WebDAV 备份 UI：`src/pages/setting/settingTypes/backupSetting.tsx` 隐藏「备份到 WebDAV」上传入口，仅保留 WebDAV 设置与从 WebDAV 恢复。
- 歌单恢复顺序修复：`src/core/musicSheet/index.ts` 调整 `resumeSheets`，恢复前清空现有歌单，再用递增时间戳写入歌曲，减少恢复后排序错乱。注意该实现改变了原有 `ResumeMode` 的追加、覆盖默认歌单、同名合并语义。
- 备份文件可读性：`src/core/backup.ts` 将备份 JSON 输出改为 2 空格格式化，便于人工检查和排错。
- Android 构建适配：`android/build.gradle` 将 `targetSdkVersion` 提升到 34，并统一 Kotlin JVM target 为 17；`android/app/build.gradle` 同步设置 Kotlin 编译目标。
- 签名材料风险：`android/app/release.jks` 出现在 `gf` 分支中。后续应避免提交签名文件、密钥、私有地址等敏感信息，改用本地配置或 CI secrets。
- Husky 钩子移除：`.husky/commit-msg`、`.husky/pre-commit` 被删除，`package.json` 移除了 `prepare: husky` 和 `husky` 依赖，但仍保留 `commit-lint`、`lint-staged` 脚本及配置。
- 锁文件变化：`yarn.lock` 存在依赖解析差异；`package-lock.json` 主要是行尾格式噪声，合并时应避免无意义的大规模锁文件重写。

## 构建、测试与开发命令
- `npm start`：启动 Metro。
- `npm run android`：运行 Android 调试版本。
- `npm run ios`：在 macOS 上运行 iOS 调试版本。
- `npm run lint`：执行 ESLint 并自动修复安全问题。
- `npm test`：执行 Jest 测试。
- `npm run build-android`：构建 Android release APK。
- `npm run generate-assets`：重新生成项目资源。

## 代码风格与命名规范
遵循现有 ESLint、Prettier 和 TypeScript 配置：4 空格缩进、保留分号、对象空格、必要的尾随逗号。React 组件使用 `PascalCase`，Hook 使用 `use*`，工具函数和变量使用 `camelCase`。从 `src/` 导入优先使用 `@/` 别名。新增方法和属性应补充中文注释，说明职责、关键参数和副作用。

## 测试规范
Jest 使用 `react-native` preset。当前测试覆盖不多，新增测试应靠近被测模块，命名为 `*.test.ts` 或 `*.test.tsx`。优先覆盖播放解析、插件管理、备份恢复、歌单排序、数据迁移等容易回归的逻辑。提交逻辑改动前至少运行 `npm test`，涉及格式或 TS/TSX 文件时运行 `npm run lint`。

## 提交与 PR 规范
提交信息遵循 commitlint 允许的类型：`feat`、`fix`、`chore`、`docs`、`perf`、`refactor`、`style`、`revert`、`ci`，例如 `fix: 修复恢复歌单顺序问题`。PR 应说明变更目的、影响范围、测试结果；涉及 UI 请附截图，涉及问题请关联 issue。插件源自身问题不要提交到本仓库。

## 安全与配置
不要提交本地签名文件、密钥或私有服务地址。Android release 凭据应通过本地配置或 CI secrets 注入，避免把 `release.keystore`、`keystore.properties` 等敏感文件纳入版本控制。
