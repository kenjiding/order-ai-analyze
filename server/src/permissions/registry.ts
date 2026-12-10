export type PermissionType = 'menu' | 'button'

export type PermissionDefinition = {
  key: string
  type: PermissionType
  label: string
  description?: string
  menuKey?: string
  sortOrder: number
}

export const PERMISSION_REGISTRY: PermissionDefinition[] = [
  { key: 'menu:efficiency', type: 'menu', label: '效率考勤', description: '到件与考勤效率分析', sortOrder: 10 },
  {
    key: 'menu:efficiency-records',
    type: 'menu',
    label: '效率考勤记录',
    description: '按日保存的效率与考勤计算结果',
    sortOrder: 15,
  },
  { key: 'menu:wage-salary', type: 'menu', label: '工资结算', description: '员工工资计算与管理', sortOrder: 20 },
  { key: 'menu:order-exception', type: 'menu', label: 'AI订单异常分析', description: '轨迹样本与异常分类分析', sortOrder: 30 },
  {
    key: 'menu:address-verify',
    type: 'menu',
    label: '收件地址校验',
    description: '批量校验运单收件地址与系统邮编是否一致（iMile 分拣坐标 + ABS 邮区边界反查）',
    sortOrder: 31,
  },
  { key: 'menu:new-merchant-monitor', type: 'menu', label: '新商家数据监控', description: '新商家货量与签收指标看板', sortOrder: 35 },
  { key: 'menu:problem-package-audit', type: 'menu', label: 'AI问题件审核', description: '问题件图片AI智能审核', sortOrder: 37 },
  {
    key: 'menu:ai-analysis',
    type: 'menu',
    label: 'AI数据分析',
    description: '自然语言问答式数据分析（试点：24H派签达标率）',
    sortOrder: 36,
  },
  {
    key: 'menu:return-to-merchant-finish',
    type: 'menu',
    label: '退返商家完结',
    description: '按集包创建时间查询集包并批量提交退返商家完结',
    sortOrder: 25,
  },
  {
    key: 'menu:scan-stat',
    type: 'menu',
    label: '扫描统计',
    description: 'PDA 扫描运单，按商家编码统计后私聊推送到飞书',
    sortOrder: 26,
  },
  { key: 'menu:vendor-analysis', type: 'menu', label: '供应商数据分析', description: '供应商客诉率与工单数据推送', sortOrder: 38 },
  {
    key: 'menu:vendor-region-map',
    type: 'menu',
    label: '供应商区域地图',
    description: '按阿德莱德收件邮编查看供应商货量 3D 分布',
    sortOrder: 38,
  },
  {
    key: 'menu:exit-alarm',
    type: 'menu',
    label: '滞留数据告警',
    description: '监控供应商滞留未出仓数据并定时推送告警',
    sortOrder: 39,
  },
  {
    key: 'menu:dispatch-alarm',
    type: 'menu',
    label: '24小时派签告警',
    description: '监控供应商24小时派签率并定时推送告警',
    sortOrder: 39,
  },
  {
    key: 'menu:dispatch-performance',
    type: 'menu',
    label: '出仓派签达成分析',
    description: '11点前出仓率与24小时派签率的最终值、交叉归因与历史回看',
    sortOrder: 39,
  },
  {
    key: 'btn:dispatch-performance:push',
    type: 'button',
    label: '出仓派签数据推送',
    description: '将供应商/路由维度的达成数据截图推送到供应商飞书群',
    menuKey: 'dispatch-performance',
    sortOrder: 40,
  },
  {
    key: 'menu:exit-rate-query',
    type: 'menu',
    label: '出仓率查询',
    description: '按到件日查询当天出仓率、次日11点出仓率及分时段占比',
    sortOrder: 39,
  },
  {
    key: 'menu:weight-stat',
    type: 'menu',
    label: '包裹重量统计',
    description: '按到件日统计包裹重量分布，支持自定义重量区间与正态分布对比',
    sortOrder: 39,
  },
  {
    key: 'menu:order-volume',
    type: 'menu',
    label: '下单量监控',
    description: '按站点每日统计电商平台下单量，支持日/周/月与商家、路由码、邮编维度趋势',
    sortOrder: 39,
  },
  { key: 'menu:chase-dispatch', type: 'menu', label: '催派推送', description: '按滞留时间统计供应商滞留订单并定时推送催派', sortOrder: 39 },
  { key: 'menu:work-order-push', type: 'menu', label: '工单推送', description: '未处理工单定时推送提醒供应商', sortOrder: 39 },
  {
    key: 'menu:package-loss-monitor',
    type: 'menu',
    label: '丢包监控',
    description: '库内/库外丢包运单监控与异常分析',
    sortOrder: 42,
  },
  { key: 'menu:push-notifications', type: 'menu', label: '推送功能', description: '飞书群机器人推送配置', sortOrder: 40 },
  {
    key: 'menu:supplier-content-push',
    type: 'menu',
    label: '供应商内容推送',
    description: '向车队供应商推送货量报表、推送文案与图片',
    sortOrder: 41,
  },
  {
    key: 'menu:push-engagement-monitor',
    type: 'menu',
    label: '推送数据监控',
    description: '监控供应商对出仓/24H派签/催派/工单推送的已读与按钮点击情况',
    sortOrder: 43,
  },
  { key: 'menu:warehouse-safety', type: 'menu', label: '仓库安全日常检查', description: '安全自查表填写与导出', sortOrder: 50 },
  {
    key: 'menu:attendance-work-time',
    type: 'menu',
    label: '出勤工作时间记录',
    description: '按工序/岗位记录员工出勤工作时长，用于计算各工序人效',
    sortOrder: 55,
  },
  { key: 'menu:system-users', type: 'menu', label: '用户管理', description: '系统用户与权限管理', sortOrder: 60 },
  {
    key: 'menu:supplier-configs',
    type: 'menu',
    label: '供应商配置',
    description: '供应商路由、站点、飞书群与推送文案的统一维护',
    sortOrder: 61,
  },
  {
    key: 'menu:priority-clients',
    type: 'menu',
    label: '优先客户配置',
    description: '维护优先客户名单（负责人、商家编码/名称、开户时间、销售团队）',
    sortOrder: 65,
  },
  {
    key: 'menu:region-package-prices',
    type: 'menu',
    label: '区域包裹价格配置',
    description: '按州维护 postcode/suburb 的派送单价、所属供应商与上一次价格',
    sortOrder: 66,
  },
  {
    key: 'menu:warehouse-settings',
    type: 'menu',
    label: '仓库/站点地址配置',
    description: '维护各州主仓地址与站点坐标，供供应商区域地图的路由难易程度计算距离',
    sortOrder: 67,
  },
  {
    key: 'menu:region-calendar',
    type: 'menu',
    label: '假期/临时开仓日历',
    description: '按州维护出仓/派送日历的例外日期（公共假期停摆、周末临时开仓分拣等），供出仓派签达成分析等功能结算时使用',
    sortOrder: 68,
  },
  {
    key: 'menu:feishu-open-api-keys',
    type: 'menu',
    label: '飞书推送 API Key 管理',
    description: '发放/禁用/删除外部系统调用飞书推送开放 API 用的 API Key',
    sortOrder: 69,
  },
  {
    key: 'menu:region-clearance-push',
    type: 'menu',
    label: '区域清货数据推送',
    description: '按大区统计派件/签收/司机/库存数据并定时推送',
    sortOrder: 70,
  },
  {
    key: 'btn:wage-salary:export',
    type: 'button',
    label: '导出工资',
    menuKey: 'wage-salary',
    sortOrder: 210,
  },
  {
    key: 'btn:wage-salary:edit',
    type: 'button',
    label: '编辑员工数据',
    menuKey: 'wage-salary',
    sortOrder: 220,
  },
  {
    key: 'btn:order-exception:analyze',
    type: 'button',
    label: '执行分析',
    menuKey: 'order-exception',
    sortOrder: 310,
  },
  {
    key: 'btn:order-exception:config-edit',
    type: 'button',
    label: '编辑仓库配置',
    menuKey: 'order-exception',
    sortOrder: 320,
  },
  {
    key: 'btn:order-exception:closure-add',
    type: 'button',
    label: '新增异常完结',
    menuKey: 'order-exception',
    sortOrder: 330,
  },
  {
    key: 'btn:order-exception:usage-stats',
    type: 'button',
    label: '用户调用量分析',
    description: '查看所有用户在 AI 异常订单分析的调用量统计',
    menuKey: 'order-exception',
    sortOrder: 340,
  },
  {
    key: 'btn:push-notifications:warehouse-efficiency',
    type: 'button',
    label: '物流运营推送',
    menuKey: 'push-notifications',
    sortOrder: 410,
  },
  {
    key: 'btn:push-notifications:attendance-scheduling',
    type: 'button',
    label: '仓库出勤/排班推送',
    menuKey: 'push-notifications',
    sortOrder: 411,
  },
  {
    key: 'btn:push-notifications:fleet-supplier',
    type: 'button',
    label: '车队供应商推送',
    menuKey: 'push-notifications',
    sortOrder: 412,
  },
  {
    key: 'btn:push-notifications:order-exception',
    type: 'button',
    label: '订单异常分析推送',
    menuKey: 'push-notifications',
    sortOrder: 413,
  },
  {
    key: 'btn:vendor-analysis:push',
    type: 'button',
    label: '供应商数据推送',
    menuKey: 'vendor-analysis',
    sortOrder: 380,
  },
  {
    key: 'btn:vendor-analysis:share',
    type: 'button',
    label: '供应商分享链接管理',
    description: '生成/重置/禁用供应商日报外部分享链接',
    menuKey: 'vendor-analysis',
    sortOrder: 381,
  },
  {
    key: 'btn:warehouse-safety:export',
    type: 'button',
    label: '导出检查表',
    menuKey: 'warehouse-safety',
    sortOrder: 510,
  },
  {
    key: 'menu:container-ledger',
    type: 'menu',
    label: '容器台账',
    description: '站点×品类的容器库存基线与变更记录',
    sortOrder: 62,
  },
  {
    key: 'menu:container-accounts',
    type: 'menu',
    label: '站点账户',
    description: '维护容器责任站点目录与用户绑定关系',
    sortOrder: 63,
  },
  {
    key: 'menu:container-transfers',
    type: 'menu',
    label: '流转记录',
    description: '容器借出/归还流转、收货确认与差异协商',
    sortOrder: 64,
  },
  {
    key: 'btn:container-accounts:manage',
    type: 'button',
    label: '管理站点账户与绑定',
    description: '新增/编辑/删除站点账户，并维护用户绑定',
    menuKey: 'container-accounts',
    sortOrder: 620,
  },
  {
    key: 'btn:container-ledger:edit',
    type: 'button',
    label: '修改台账数量',
    description: '手工调整站点×品类的在库数量，需填写原因类型与说明，留档到变更记录',
    menuKey: 'container-ledger',
    sortOrder: 625,
  },
  {
    key: 'btn:container-ledger:delete',
    type: 'button',
    label: '删除台账记录',
    menuKey: 'container-ledger',
    sortOrder: 630,
  },
  {
    key: 'btn:container-ledger:manage-types',
    type: 'button',
    label: '管理容器品类',
    description: '新增、改名、停用容器品类；品类是全站共用的基础数据',
    menuKey: 'container-ledger',
    sortOrder: 635,
  },
  {
    key: 'btn:container:view-all',
    type: 'button',
    label: '查看全部站点数据',
    description: '容器台账/流转记录与转出方、接收方下拉不再受站点绑定限制，范围等同管理员',
    menuKey: 'container-transfers',
    sortOrder: 610,
  },
  {
    key: 'btn:container-transfers:proxy-confirm',
    type: 'button',
    label: '代确认收货',
    description: '接收方无系统账号时，凭线下回单单方面确认并入账',
    menuKey: 'container-transfers',
    sortOrder: 640,
  },
  {
    key: 'btn:container-transfers:void',
    type: 'button',
    label: '作废已确认的流转',
    description: '已入账的流转记错时反向冲回余额并留档；不删记录，冲账流水可追溯',
    menuKey: 'container-transfers',
    sortOrder: 650,
  },
  {
    key: 'btn:package-loss-monitor:analyze',
    type: 'button',
    label: '查询并分析',
    menuKey: 'package-loss-monitor',
    sortOrder: 420,
  },
]

/** 可分配给普通用户的权限；超级管理员通过 role 拥有全部能力，不通过 permission 分配用户管理 */
export const ASSIGNABLE_PERMISSION_REGISTRY = PERMISSION_REGISTRY.filter(
  (item) => item.key !== 'menu:system-users',
)

/**
 * 默认全员开放的权限 key：新建用户时自动带上（见 userService.createUser），
 * 已有用户由 db/seed.ts 的 grantDefaultPermissionsToAllUsers 在每次启动时补齐。
 * 只影响「默认是否勾选/补发」，之后仍可在「用户管理」里对单个账号收回——
 * 不是绕过权限系统，只是省得每次新建用户都要记得手动勾。
 */
export const DEFAULT_GRANTED_PERMISSION_KEYS: string[] = ['menu:region-calendar']

export type UserRole = 'super_admin' | 'user'

export const SUPER_ADMIN_ROLE: UserRole = 'super_admin'
export const USER_ROLE: UserRole = 'user'
