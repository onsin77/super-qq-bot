// ZeroBot 脚本功能目录、自然语言别名归一化与安全沙箱校验

// 绝对禁止通过 AI 自然语言通道执行的管理/系统/凭据指令
const BLOCKED_COMMAND_RULES = [
  {
    re: /(?:^|\s)\/?(?:升为管理|取消管理|踢出群聊|退出群聊|开启全员禁言|解除全员禁言|禁言|解禁|设置头衔|改群名|退群|全群禁言|撤回)/i,
    reason: '群管理与撤回操作属于管理员专属权限，AI 脚本通道禁止执行'
  },
  {
    re: /(?:^|\s)\/?(?:全局响应|全局沉默|此处启用所有插件|此处禁用所有插件|启用|禁用|停用|关闭所有插件|开启所有插件|enable|disable|block|unblock|响应|response|沉默|silence|添加违禁词|删除违禁词|违禁词|重置花名册|重置所有花名册|好感度数据整理|管理钱包余额|设置硬币名称|设置CD|允许自由恋爱|禁止自由恋爱|允许牛头人|禁止牛头人)/i,
    reason: '插件开关、群体配置与全局状态修改不允许由群友通过自然语言触发'
  },
  {
    re: /(?:^|\s)\/?(?:runcode|>runcode|run\b|inject|重启|关机|获取BDAKey|配置BDAKey|登录QQ空间|登录据意查句|登录网易云|查看apikey|steam绑定|设置.*?(?:key|cookie|密码|token|api)|更新(?:gal|vup|屌图|吊图)|刷新所有本地setu)/i,
    reason: '系统代码执行、重启或账号凭据配置指令已被安全沙箱拦截'
  }
];

// 允许保留前导 `/` 的极少数 ZBP 指令
const KEEP_SLASH_COMMANDS = ['/ydp', '/yds', '/ydb'];

// 常见自然语言说法 -> ZBP 精确指令名
const EXACT_ALIASES = new Map([
  ['塔罗', '抽塔罗牌'],
  ['塔罗牌', '抽塔罗牌'],
  ['抽塔罗', '抽塔罗牌'],
  ['单张塔罗', '抽塔罗牌'],
  ['圣三角', '塔罗牌阵圣三角'],
  ['圣三角牌阵', '塔罗牌阵圣三角'],
  ['时间之流', '塔罗牌阵时间之流'],
  ['时间之流牌阵', '塔罗牌阵时间之流'],
  ['四要素', '塔罗牌阵四要素'],
  ['四要素牌阵', '塔罗牌阵四要素'],
  ['五牌阵', '塔罗牌阵五牌阵'],
  ['吉普赛十字', '塔罗牌阵吉普赛十字'],
  ['马蹄', '塔罗牌阵马蹄'],
  ['六芒星', '塔罗牌阵六芒星'],
  ['六芒星牌阵', '塔罗牌阵六芒星'],
  ['今日运势', '运势'],
  ['每日运势', '运势'],
  ['算运势', '运势'],
  ['测运势', '运势'],
  ['算一卦', '求签'],
  ['浅草寺求签', '求签'],
  ['早报', '今日早报'],
  ['每日早报', '今日早报'],
  ['新闻早报', '今日早报'],
  ['摸鱼日历', '摸鱼人日历'],
  ['摸鱼', '摸鱼人日历'],
  ['抽群老婆', '娶群友'],
  ['群老婆', '娶群友'],
  ['今日群老婆', '娶群友'],
  ['群友老婆', '娶群友'],
  ['老婆列表', '群老婆列表'],
  ['我的钱包', '查看我的钱包'],
  ['查钱包', '查看我的钱包'],
  ['钱包', '查看我的钱包'],
  ['钱包余额', '查看钱包余额'],
  ['钱包榜', '查看钱包排名'],
  ['钱包排行', '查看钱包排名'],
  ['等级榜', '查看等级排名'],
  ['等级排行', '查看等级排名'],
  ['水群榜', '查看水群排名'],
  ['水群排行', '查看水群排名'],
  ['水群排名', '查看水群排名'],
  ['查水群', '查询水群'],
  ['好感度', '查好感度'],
  ['查好感', '查好感度'],
  ['kfc', '疯狂星期四'],
  ['v我50', '疯狂星期四'],
  ['疯狂星期四文案', '疯狂星期四'],
  ['菜谱', '随机菜谱'],
  ['吃什么', '随机菜谱'],
  ['做什么菜', '随机菜谱'],
  ['猪猪', '随机猪猪'],
  ['来份猪猪', '随机猪猪'],
  ['来个猪猪', '随机猪猪'],
  ['笑话', '讲个笑话'],
  ['讲笑话', '讲个笑话'],
  ['毒鸡汤', '来碗毒鸡汤'],
  ['绿茶', '来碗绿茶'],
  ['朋友圈', '发个朋友圈'],
  ['搜番', '以图搜番'],
  ['搜图', '以图搜图'],
  ['识图', '动漫识图'],
  ['原神抽卡', '原神十连'],
  ['十连', '原神十连'],
  ['投胎', 'reborn'],
  ['二次元老婆', '抽老婆'],
  ['今日二次元老婆', '抽老婆'],
  ['天气/日历', '摸鱼人日历']
]);

// 前缀别名：把口语前缀归一化为 ZBP 精确正则前缀
const PREFIX_ALIASES = [
  ['搜猪猪', '搜索猪猪'],
  ['找猪猪', '搜索猪猪'],
  ['找歌', '点歌'],
  ['放首歌', '点歌'],
  ['来首歌', '点歌'],
  ['听歌', '点歌'],
  ['网易云点歌', '网易点歌'],
  ['qq音乐点歌', 'qq点歌'],
  ['抽象话', '抽象翻译'],
  ['翻译抽象话', '抽象翻译'],
  ['塔罗解牌', '解塔罗牌'],
  ['查询塔罗', '解塔罗牌'],
  ['问塔罗', '抽塔罗牌'],
  ['占卜塔罗', '抽塔罗牌'],
  ['查好感', '查好感度']
];

export function checkCommandSafety(rawCommand) {
  const cmd = String(rawCommand || '').trim();
  if (!cmd) return { safe: false, reason: '指令内容为空' };
  for (const rule of BLOCKED_COMMAND_RULES) {
    if (rule.re.test(cmd)) {
      return { safe: false, reason: rule.reason };
    }
  }
  return { safe: true };
}

/**
 * 把模型或用户的自然写法归一化为 ZeroBot-Plugin 精确匹配的触发串。
 */
export function normalizeZbpCommand(rawCommand, { sendTextDirectly = false } = {}) {
  let cmd = String(rawCommand || '').trim();
  // 去掉误带的开头 @某人
  cmd = cmd.replace(/^@\S+\s+/, '').trim();

  // 剥离误加的前导斜杠（保留 /ydp /yds /ydb）
  if (cmd.startsWith('/')) {
    const lower = cmd.toLowerCase();
    const keepSlash = KEEP_SLASH_COMMANDS.some((p) => lower === p || lower.startsWith(`${p} `));
    if (!keepSlash) {
      cmd = cmd.slice(1).trim();
    }
  }

  const lower = cmd.toLowerCase();
  if (EXACT_ALIASES.has(lower)) {
    cmd = EXACT_ALIASES.get(lower);
  } else {
    for (const [prefix, replacement] of PREFIX_ALIASES) {
      if (lower.startsWith(prefix)) {
        const rest = cmd.slice(prefix.length).trim();
        cmd = rest ? `${replacement} ${rest}` : replacement;
        break;
      }
    }
  }

  // 抽单张塔罗牌带问题时：如果未要求 ZBP 直接原样长文输出，则简化为不带问题的抽牌，
  // 让 ZBP 毫秒级出牌面图与固定释义，再由小鲸鱼亲手结合问题做可爱解读，避免 ZBP 内部慢调大模型超时。
  if (!sendTextDirectly) {
    const mSingleTarot = /^(抽(?:塔罗牌|大阿(?:尔)?卡纳|小阿(?:尔)?卡纳))\s+(.+)$/.exec(cmd);
    if (mSingleTarot) {
      cmd = mSingleTarot[1];
    }
  }

  const requiresPicture = /^(?:以图搜番|搜番|搜索番剧|以图搜图|搜索图片|以图识图|搜图\d*|动漫识图|gal识图|鉴赏图片|nsfw打分|颜值鉴定|清晰术)/i.test(cmd);
  const groupOnly = /^(?:娶群友|群老婆列表|查好感度|好感度列表|组cp|查询水群|查看水群排名|查看钱包排名|查看等级排名|获得签到背景|牛牛|打胶|jj|下棋|chess|鉴赏图片|动漫识图|gal识图|nsfw打分|早安|晚安|打劫)/i.test(cmd);

  return { command: cmd, requiresPicture, groupOnly };
}

// 常用中文动作/表情说法 -> meme-generator 模板 key
export const MEME_ALIASES = {
  '摸头': 'petpet',
  '摸摸头': 'petpet',
  '摸': 'petpet',
  '摸摸': 'petpet',
  'rua': 'petpet',
  '揉头': 'petpet',
  '拍': 'pat',
  '拍拍': 'pat',
  '抱': 'hug',
  '抱抱': 'hug',
  '拥抱': 'hug',
  '蹭': 'capoo_rub',
  '蹭蹭': 'capoo_rub',
  '贴贴': 'tightly',
  '紧贴': 'tightly',
  '紧紧贴着': 'tightly',
  '亲': 'decent_kiss',
  '亲亲': 'decent_kiss',
  '像样的亲亲': 'decent_kiss',
  '啾啾': 'jiujiu',
  '敲': 'hammer',
  '锤': 'hammer',
  '敲打': 'knock',
  '打拳': 'punch',
  '揍': 'punch',
  '冲': 'punch',
  '搓': 'rub',
  '搓搓': 'rub',
  '丢': 'throw',
  '扔': 'throw',
  '阿罗娜扔': 'arona_throw',
  '智乃扔': 'chino_throw',
  '吃': 'eat',
  '吞': 'eat',
  '可莉吃': 'klee_eat',
  '普拉娜吃': 'plana_eat',
  '啃': 'bite',
  '咬': 'bite',
  '胡桃啃': 'hutao_bite',
  '纳西妲咬': 'nahida_bite',
  '纳西妲啃': 'nahida_bite',
  '舔': 'prpr',
  '舔屏': 'prpr',
  'prpr': 'prpr',
  '爬': 'crawl',
  '撕': 'capoo_rip',
  '怒撕': 'rip_angrily',
  '膜拜': 'worship',
  '磕头': 'worship',
  '鼓掌': 'applaud',
  '打工人': 'back_to_work',
  '继续干活': 'back_to_work',
  '加油': 'support',
  '精神支柱': 'support',
  '结婚': 'marriage',
  '结婚申请': 'marriage',
  '结婚登记': 'marriage',
  '离婚': 'divorce',
  '阿尼亚喜欢': 'anya_suki',
  '永远喜欢': 'always_like',
  '我永远喜欢': 'always_like',
  '一直': 'always',
  '小天使': 'little_angel',
  '我老婆': 'my_wife',
  '完美': 'perfect',
  '偷笑': 'cover_face',
  '捂脸': 'cover_face',
  '震惊': 'shock',
  '无语': 'speechless',
  '疑惑': 'confuse',
  '蒙蔽': 'confuse',
  '哭哭': 'sad',
  '打call': 'support',
  '举牌': 'firefly_holdsign',
  '流萤举牌': 'firefly_holdsign',
  '布洛妮娅举牌': 'bronya_holdsign',
  '大鸭鸭举牌': 'bronya_holdsign',
  '虹夏举牌': 'nijika_holdsign',
  '宁宁举牌': 'ayachi_holdsign',
  '猫羽雫举牌': 'nekoha_holdsign',
  '唐可可举牌': 'tankuku_raisesign',
  '咖波说': 'capoo_say',
  '咖波画': 'capoo_draw',
  '咖波蹭': 'capoo_rub',
  '咖波指': 'capoo_point',
  '咖波炖': 'capoo_stew',
  '洛天依说': 'luotianyi_say',
  '洛天依需要': 'luotianyi_need',
  '鲁迅说': 'luxun_say',
  'ba说': 'ba_say',
  '蔚蓝档案说': 'ba_say',
  '喜报': 'good_news',
  '悲报': 'bad_news',
  '5000兆': '5000choyen',
  '五千兆': '5000choyen',
  '红温': 'blood_pressure',
  '血压': 'blood_pressure',
  '小画家': 'painter',
  '这像画吗': 'paint',
  '垃圾': 'garbage',
  '垃圾桶': 'garbage',
  '出警': 'police',
  '警察': 'police1',
  '安全感': 'safe_sense',
  '踩': 'step_on',
  '弹脑门': 'flick',
  '摸鱼': 'back_to_work',
  '加载中': 'loading',
  '问号': 'ask',
  '盯': 'stare_at_you',
  '汤姆盯': 'jerry_stare',
  '杰瑞盯': 'jerry_stare',
  '可达鸭': 'psyduck',
  '远离': 'keep_away',
  '交个朋友': 'make_friend',
  '想要': 'need',
  '你可能需要': 'need',
  '玩游戏': 'play_game',
  '打游戏': 'play_game',
  '一起玩': 'play_together',
  '转': 'turn',
  '旋转': 'rotate_3d',
  '滚': 'roll',
  '扭': 'clauvio_twist',
  '点赞': 'support',
  '爱你': 'love_you',
  '永远爱你': 'love_you',
  '抱大腿': 'hug_leg',
  '心心眼': 'fanatic',
  '狂热': 'fanatic',
  '小丑': 'clown',
  '世界第一可爱': 'sekaiichi_kawaii'
};

// ZBP 传统制图插件关键词（当 meme-generator 找不到匹配模板时回退 ZBP gif 插件）
export const ZBP_GIF_KEYWORDS = new Set([
  '搓', '冲', '摸', '拍', '丢', '吃', '敲', '啃', '蹭', '爬', '撕',
  '灰度', '上翻', '下翻', '左翻', '右翻', '反色', '浮雕', '打码', '负片', '旋转', '变形',
  '亲', '结婚申请', '结婚登记', '阿尼亚喜欢', '像只', '我永远喜欢', '永远喜欢', '像样的亲亲',
  '国旗', '不要靠近', '万能表情', '空白表情', '采访', '需要', '你可能需要', '这像画吗',
  '小画家', '完美', '玩游戏', '出警', '警察', '舔', '舔屏', 'prpr', '安全感', '精神支柱',
  '想什么', '墙纸', '为什么at我', '交个朋友', '打工人', '继续干活', '兑换券', '注意力涣散',
  '垃圾桶', '垃圾', '捶', '啾啾', '2敲', '听音乐', '永远爱你', '2拍', '顶', '捣', '打拳',
  '滚', '吸', '嗦', '扔', '锤', '紧贴', '紧紧贴着', '转', '蒙蔽', '踩', '好玩', '2转',
  '2滚', '踢球', '2舔', '可莉吃', '胡桃啃', '怀', '砰', '你犯法了', '炖', '2蹭', '诶嘿',
  '膜拜', '吞', '揍', '给我变', '玩一下', '不要看', '小天使', '你的', '我老婆', '远离', '抬棺', '一直'
]);

export const ZBP_FEATURE_CATALOG = [
  {
    category: '运势与占卜',
    items: [
      { name: '每日运势 / 抽签', command: '运势', desc: '生成今日二次元运势签图（按天固定）' },
      { name: '浅草寺求签 / 解签', command: '求签 / 解签', desc: '抽取浅草寺观音灵签并解读' },
      { name: '抽塔罗牌', command: '抽塔罗牌 / 抽3张塔罗牌 / 抽小阿卡纳', desc: '抽牌展示牌面与正逆位释义' },
      { name: '解塔罗牌', command: '解塔罗牌 <牌名>', desc: '查询指定塔罗牌的正逆位详细含义' },
      { name: '塔罗牌阵', command: '塔罗牌阵圣三角 / 时间之流 / 四要素 / 六芒星', desc: '多牌位牌阵占卜（合并转发输出）' },
      { name: '抽扑克牌', command: '抽扑克', desc: '随机抽一张扑克牌' }
    ]
  },
  {
    category: '群聊互动与老婆',
    items: [
      { name: '每日签到', command: '签到', desc: '签到打卡领经验与钱包金币，生成签到图' },
      { name: '娶群友', command: '娶群友', desc: '今天在群里随机娶一位群友（限群聊）' },
      { name: '群老婆列表 / 好感度', command: '群老婆列表 / 查好感度 / 好感度列表', desc: '查看今日群老婆与好感度' },
      { name: '组CP / 磕CP', command: '组cp @A @B / 磕cp 角色A 角色B', desc: '生成CP短打小故事' },
      { name: '二次元老婆 / waifu', command: '抽老婆 / waifu', desc: '随机抽取二次元老婆图' },
      { name: 'shindan 测定', command: '今天是什么少女 / 今日老婆 / 异世界转生 / 卖萌', desc: '趣味性格与身份测定' },
      { name: '投胎模拟器', command: 'reborn', desc: '随机投胎出身地模拟' }
    ]
  },
  {
    category: '实用资讯与点歌',
    items: [
      { name: '今日早报', command: '今日早报', desc: '生成今日新闻早报长图' },
      { name: '摸鱼人日历', command: '摸鱼人日历', desc: '生成摸鱼人日历提醒图' },
      { name: '多平台点歌', command: '点歌 <歌名> / 网易点歌 <歌名> / qq点歌 <歌名>', desc: '发送音乐分享卡片' },
      { name: '做饭指南', command: '随机菜谱 / 怎么做<菜名>', desc: '程序员做饭菜谱查询' },
      { name: '选择困难帮手', command: '选择A还是B', desc: '帮你从多个选项中随机选一个' },
      { name: '钱包与排行', command: '查看我的钱包 / 查看钱包排名 / 查看等级排名', desc: '查询金币与等级' },
      { name: '水群与热词统计', command: '查询水群 / 查看水群排名 / 热词', desc: '群聊活跃度与词频统计' }
    ]
  },
  {
    category: '趣味文案与玩梗',
    items: [
      { name: '疯狂星期四', command: '疯狂星期四', desc: '随机一条肯德基疯狂星期四文学' },
      { name: '沙雕与彩虹屁', command: '哄我 / 夸夸 / 讲个笑话 / 来碗毒鸡汤 / 来碗绿茶 / 发个朋友圈', desc: '各种沙雕/安慰/夸夸文案' },
      { name: '一言 / 舔狗日记 / 小红书', command: '一言 / 舔狗日记 / 捧场 / 有梗', desc: '语录与玩梗文案' },
      { name: '来份猪猪', command: '随机猪猪 / 搜索猪猪 <关键词>', desc: '发送可爱猪猪表情图' },
      { name: '加密与抽象翻译', command: '抽象翻译 <文本> / 齁语加密 <文本> / 六十四卦加密 <文本>', desc: '趣味文字转换与加解密' }
    ]
  },
  {
    category: '以图识图与二次元',
    items: [
      { name: '以图搜番', command: '以图搜番 (需附图片)', desc: '识别动漫截图出处' },
      { name: '动漫/Gal 识图', command: '动漫识图 / gal识图 (需附图片)', desc: '识别动画或 Galgame 角色' },
      { name: '以图搜图', command: '以图搜图 (需附图片)', desc: 'SauceNAO 搜原图出处' },
      { name: '游戏王查卡', command: '/ydp <卡名> / 查卡价 <卡名>', desc: '游戏王卡图效果与价格查询' },
      { name: '原神模拟抽卡', command: '原神十连', desc: '模拟原神十连抽卡' }
    ]
  }
];

export function searchFeatureCatalog(query = '') {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return ZBP_FEATURE_CATALOG;
  const out = [];
  for (const cat of ZBP_FEATURE_CATALOG) {
    const catMatch = cat.category.toLowerCase().includes(q);
    const matchedItems = catMatch
      ? cat.items
      : cat.items.filter((it) =>
          it.name.toLowerCase().includes(q)
          || it.command.toLowerCase().includes(q)
          || it.desc.toLowerCase().includes(q)
        );
    if (matchedItems.length) {
      out.push({ category: cat.category, items: matchedItems });
    }
  }
  return out;
}
