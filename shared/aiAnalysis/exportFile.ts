/** AI 对话里一次"导出数据集"的产出——真实文件字节从不进模型的上下文，模型只决定导出哪个数据集、按什么条件筛，
 * 文件本身由服务端确定性生成，聊天消息里只带一个下载链接。 */
export type AiExportFile = {
  /** 下载时建议的文件名，比如 "export-GG137.csv" */
  filename: string
  /** 后端相对路径，前端拼接 API 根地址后直接当 <a href> 用，浏览器走正常导航携带 cookie 鉴权 */
  url: string
  /** 导出的行数，聊天里直接报给用户，不用再猜文件有多大 */
  rowCount: number
}
