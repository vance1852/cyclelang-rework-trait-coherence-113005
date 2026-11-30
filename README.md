# 翻新检测插件的局部实例与跨站编译一致性

`fixtures/program.txt` 保存原始示例规程，`fixtures/records.json` 保存与之对应的合成工位或业务记录。
`fixtures/program2.lang`、`fixtures/program3.lang` 是本工具链使用的本地声明语言完整示例。

## 问题背景

两个维修站在各自的检验包里都实现了“可复测”约定，且都叫 `metric`：

- 甲站把旧编码看成**毫米**：`read(x) = x`
- 乙站同名实现读的是**刻度值**：`read(x) = x * 2`

公共包刊出泛型测量函数后会被挑选不同实例编译。若到目标站才按名字重新选择，
已确认的同类型结果可能改变。本项目用一套本地声明语言 + 编译链接 + 合成调用器，
保证**实例身份可审计、选择在编译期固定、已发产物不可变**。

## 语言特性（`src/lexer.mjs` `src/parser.mjs`）

- **参数化实现**：`impl Measure<Used> = metric { read(x) = ... }`
- **能力约束**：`fn relabel<T>(x:T) where Measure<T> = read(x);`
- **相等契约能力**：`trait SameMeasure<T>`，只允许同一语义实例，或由显式见证桥接
- **局部导入**：`import stationA;`——未导入作用域的实例不可见（不做全局唯一禁令）
- **显式实例绑定**：`with Measure<Used> = stationA.metric`，支持限定名消歧
- **同一泛型可有两份实现**：两站各自的 `metric` 共存，身份由内容哈希区分
- **专用入口**：`entry 名<类型>(调用) -> 单位 [expect n] [with ...] [on target];`
- **带站定类型的实参**：`stationA.Used(3)`，让同类型的两个实参解析到不同作用域实例

### 关键策略（为什么不采用另外两种做法）

| 策略 | 后果 | 本工具链的做法 |
| --- | --- | --- |
| 全局禁止局部实例 | 独立站点无法同时各自使用 | 不设全局禁令，实例作用域隔离 + 局部导入控制可见性 |
| 按最近定义/名字隐式重选 | 公共泛型内部依赖在目标站断开重接、已确认结果漂移 | 只允许“唯一可见候选”或“显式绑定/见证”，多候选即判歧义待核 |

## 实例身份与不可变产物（`src/compiler.mjs` `src/identity.mjs`）

- 每个实例的 `instanceId` = 哈希（能力 + 类型 + **作用域** + 成员体）。
  同名不同语义必然得到不同 id；同输入重复编译 id 稳定。
- 编译输出内容寻址产物 `artifact`，含实例目录 `catalog`、作用域树 `scopeTree`、
  每个入口的计划 `plan` 与审计 `audit`。
- 计划树是纯数据，运行时只按 `instanceId` 在产物自带目录里取实例，**不做任何按名环境查找**。
  因此重新编译、改名都不会影响已发产物的执行。
- `SameMeasure` 见证（`src/compiler.mjs` 的 witness）带 `measures` 与 `unify` 换算方法；
  自反情况派生 `derived:refl:*` 见证。缺证据的组合保持 `pending`，绝不替调用方猜解。

## 目标、链接与调用器（`src/linker.mjs` `src/runtime.mjs`）

两种目标与 `fixtures/records.json` 的 `targets` 对应：

- **static**：只接静态可执行入口，`entryCap = 1`；多个产物可分别独立载入各自的 static 目标，
  同一目标不能混入第二个入口，也不接受调用处字典参数。
- **dynamic**：允许在调用处传实现或见证（`evidence`），也可载入专化产物；传证后重做相等契约检查。

调用回执 `receipt` 含产物 id、**实例目录指纹**、实返回单位与契约单位比对、
expect 核对、证据链与作用域追溯。单位不符记 `contract_violation`；待核记 `pending`。

## 审计与追溯

- `traceEntry(artifact, entry)`：从一次入口追出实际选择了哪个作用域、哪个实例、依据是什么
  （`unique` / `qualified-arg` / `explicit` / `inherited` / `derived`），并列出当时的全部候选。
- `traceReceipt(store, receiptId)`：从回执反查完整追溯链。

## 反例对照（`src/naive.mjs`）

`naiveRun` 模拟“目标站按名字就近重选”的错误策略：忽略编译期 `instanceId`，
只按 impl 名字在目标作用域就近匹配。演示显示它会让已确认结果从 6 悄悄漂移到 9，
而正式工具链下旧产物仍返回 6（见 `recompile-immutability` 与 `naive-nearest-by-name` 阶段）。

## 交换约定（原有）

SameMeasure 要求实例身份相同。dynamic 允许传具名实现，也可载入专化产物。
static 只支持一个调用入口，允许独立载入多个产物。旧回执含产物和实例目录指纹。

## 读取资料（原有）

`fixtures/wire.json` 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。
测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。
分片边界没有消息含义。

使用 Node.js（见 `.node-version`）和标准库。

## 命令

```bash
node --test                      # 全部测试（含原有 4 个 + 工具链测试）
node input.mjs                   # 查看输入摘要

node src/cli.mjs compile fixtures/program2.lang --out build
node src/cli.mjs link    <artifactId> --target static --entries relabelA
node src/cli.mjs run     <artifactId> relabelB --target static
node src/cli.mjs run     <artifactId> relabelA --target dynamic --evidence evidence.json
node src/cli.mjs trace   <artifactId> viaCommonB
node src/cli.mjs trace   rcpt:<receiptId>
node src/cli.mjs recompile <改过的源文件> --out build   # 旧产物保留、新产物得到新身份
node src/cli.mjs naive   <artifactId> relabelB           # 反例：就近按名重选
node src/cli.mjs demo                                   # 端到端编排，输出分阶段报告
```

## 模块一览

| 文件 | 职责 |
| --- | --- |
| `src/identity.mjs` | 规范化 JSON、SHA-256、内容指纹 |
| `src/lexer.mjs` `src/parser.mjs` | 词法、递归下降语法分析 |
| `src/compiler.mjs` | 作用域树、实例目录、字典解析、单子化、coherence、审计、产物 |
| `src/runtime.mjs` | 计划树解释器（只认 instanceId） |
| `src/linker.mjs` | 产物库、两种目标链接、合成调用器、回执、追溯 |
| `src/naive.mjs` | “就近按名重选”反例模拟器 |
| `src/demo.mjs` `src/cli.mjs` | 端到端编排与命令行 |
