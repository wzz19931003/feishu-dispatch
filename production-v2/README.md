# 飞书派单运行与升级

配置前确认本地 Node.js 24 或以上。安装依赖使用 `npm ci --omit=dev`。可从 [通用配置模板](../config.workflow.example.json) 开始，凭据、主机名、源表与销售目标字段的标识只保存在本机私有配置 `config.workflow.local.json` 中。每个销售需要独立的个人 Base。

在安装或启用前检查应用权限和文档授权、事件订阅及所有字段映射。运行 `node production-v2/cli.mjs --check` 检查本机配置，运行 `--inspect` 检查云端字段，已有状态库可用 `--plan` 预演派单。预演会读云端并可能在本地增加审计结构。只有生产机可启用顶层 `enabled` 和 `notification.enabled`，同一业务只能运行一个实例。

已有 v2 更新时，先停旧进程并运行 `node production-v2/backup.mjs`。在原目录更新程序文件、保留 `data/workflow.sqlite`，不用重新初始化。v1 迁移时用原 v1 一致备份及原配置核对数据身份，通过 `production-v2/migration.mjs` 写入独立的新库，再做静默基线。发送结果未确认的旧任务进入核查。不要覆盖任何已有状态库，也不要有意用旧状态覆盖已经处理新业务的程序。

上线前用专用测试数据核查分配、个人表和反馈、通知去重、原负责人以及访问边界。参考 [个人表同步](SALES-MIRROR.md) 和 [员工管理](STAFF-MANAGEMENT.md)。
## 个人表附件与订单只读核验

沟通截图使用现有客资和个人表记录的对应关系。派单与状态回写优先，附件只在空闲时处理。发生改派时，附件跟随已确认的个人表记录撤销流程。

截图同步默认关闭。启用时，在原项目目录放置 `config.attachments.local.json`，固定总表附件字段和每张获准个人表的 Base、数据表、字段及人员身份。每张表需要普通员工账号验收、独立文档访问范围核对和当时的权限指纹。授权变化、验证过期或表结构变化时暂停该表。详细配置请参考附件模块的验证接口。安装包不包含企业绑定。

在正在运行的部署目录用 `node production-v2/cli.mjs --status` 只读查看 `attachmentSync`。`not_configured` 表示未设置，`disabled` 表示已关闭，`blocked` 表示配置未通过检查，`enabled` 表示已启用。启用时 `ready` 反映扫描是否已准备好附件任务，`configuredTargets` 是已配置的个人表数量，`expiredProofs` 和 `notYetValidProofs` 分别统计过期和未到生效时间的权限验收。状态只显示汇总与错误码。

启用前请逐表核对独立访问范围，并让收单销售用本人账号确认能打开自己的个人表。再用一位未获该表权限的普通员工账号核对该表仍拒绝访问。确认这两项后，才为该表配置附件试点。试点用有截图的正常客资，确认该销售能从本人个人表打开同步来的原图。

订单核验命令为 `node production-v2/cli.mjs --audit-orders`，使用本机的 `config.orders.local.json`。只输出汇总，保留儿童数，订单编号仅作显示。销售订单投影排除成本、毛利、返佣和返款。此命令不启动派单或修改订单。真实订单回写还需要能同时校验记录版本和当前成交销售的写入入口。
