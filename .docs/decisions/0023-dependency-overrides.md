# 0023 用 pnpm overrides 修传递依赖的漏洞

## 背景

- `pnpm audit` 是必过检查，有高危或严重漏洞就失败，main 上的 PR 全部合并不了。
- `tar` 7 有一批高危漏洞，到 8.0.2 才全部修好。它由开发依赖 license-checker-rseidelsohn 经 `@npmcli/arborist` 引入，arborist 再经 `pacote` 和 `node-gyp` 两条路用到它；license-checker-rseidelsohn 固定了 arborist 的版本，连最新的 pacote 和 node-gyp 也只接受 tar 7，所以升级这些包修不好。
- license-checker-rseidelsohn 只读已安装的依赖树，不解压任何压缩包，用不到 tar 有漏洞的解压代码。
- `cross-spawn` 的严重漏洞在 7.1.0 修好，引入它的 `execa` 接受 7.1.x，刷新锁文件就够了，不需要额外设置。

## 比较过的方案

- 用 `pnpm-workspace.yaml` 的 `overrides` 把 tar 强制到 8.0.2 以上。
- 用 pnpm 的 `auditConfig.ignoreGhsas` 逐条忽略这些 tar 漏洞，写明理由。
- 去掉 license-checker-rseidelsohn，许可证只用 `pnpm licenses list` 检查。

## 决定

- `pnpm-workspace.yaml` 的 `overrides` 把 tar 固定在 `^8.0.2`，旁边写明原因。
- audit 的规则不放松，不忽略任何漏洞。

## 理由

- audit 照样拦住所有高危和严重漏洞，以后 tar 再出漏洞也查得到。
- 两个许可证工具互相补漏的能力保留：license-checker-rseidelsohn 跟着 `package.json` 走依赖树，`pnpm licenses list` 能看到可选依赖。
- 许可证检查不解压压缩包，tar 的大版本变化影响不到它；`task licenses` 照常通过就说明它还能工作。

## 代价

- pacote 和 node-gyp 声明只接受 tar 7，强制用 tar 8 超出了它们声明的范围；许可证检查以外的用法没有经过验证。
- 这条覆盖要人记得去掉：上游接受 tar 8 以后，它就多余了。

## 何时重新考虑

pacote 和 node-gyp 接受 tar 8、license-checker-rseidelsohn 也用上这些版本时，去掉这条覆盖；`task licenses` 因 tar 失败时，改用上面的另外两个方案之一。

Last changed: #15 (2026-12-02)
