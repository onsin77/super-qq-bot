// 统一把 QQ Agent 进程时区固定为北京时间（Asia/Shanghai，UTC+8）。
// 作为应用最早加载的模块之一，确保任何依赖本地时间的模块在初始化之前即对齐北京时间。
process.env.TZ = 'Asia/Shanghai';
export const BEIJING_TZ = 'Asia/Shanghai';
