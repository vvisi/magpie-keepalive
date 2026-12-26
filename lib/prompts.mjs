import { randomInt } from 'node:crypto'

// Only the index is recorded. Keep the order stable when extending the built-in checks.
const groups = [
  ['把“{}”翻译成英文，只写译文。', '山间小路', '清晨的阳光', '今天是星期三', '打开窗户', '蓝色的雨伞', '一杯温水', '明天见', '一张车票', '湖面很平静', '请稍等', '图书馆', '周末愉快'],
  ['用一句简短的话解释{}。', '彩虹的形成', '潮汐', '光合作用', '闰年', '日食', '蒸发', '静电', '回声', '指南针的原理', '水的沸点', '时差', '浮力'],
  ['给“{}”找一个近义词，仅写一个词。', '明亮', '安静', '快速', '微小', '温暖', '辽阔', '简洁', '平稳', '愉快', '仔细', '珍贵', '透明'],
  ['写出{}，用顿号分隔。', '三种乐器', '两种候鸟', '三种球类运动', '两种可再生能源', '三种水果', '两种常见的树', '三种几何图形', '两种水上运动', '三种哺乳动物', '两种常见的金属', '三种颜色', '两种交通工具'],
  ['将以下数字从小到大排列，只返回排序结果。{}', '18,7,42,3', '21,9,6,16', '33,10,5,26', '81,60,94,17', '2,8,3,1', '70,16,28,55', '13,72,18,14', '55,12,44,5', '14,92,23,8', '31,12,7,3', '20,6,19,12', '76,5,45,9'],
  ['请给“{}”取一个四字标题。', '雨后的山林', '海边看日出', '夏日荷塘', '冬日读书', '月夜散步', '秋收的田野', '夜里的城市', '春天的公园', '傍晚的渔船', '花开的街道', '雪后的村庄', '云中的山峰'],
  ['{}等于多少？只回答数字。', '2 小时换算成分钟', '3 千克换算成克', '4 米换算成厘米', '2 天换算成小时', '5 千米换算成米', '6 分钟换算成秒', '1.5 升换算成毫升', '2 周换算成天', '半小时换算成秒', '4 年换算成月', '8 厘米换算成毫米', '3 公顷换算成平方米'],
  ['把“{}”翻译成中文，只写译文。', 'fresh air', 'a quiet garden', 'good morning', 'stay curious', 'a paper plane', 'clear skies', 'the last train', 'green tea', 'open the door', 'read a book', 'on the way', 'a sunny afternoon'],
]

export const prompts = groups.flatMap(([pattern, ...items]) => items.map(item => pattern.replace('{}', item)))

export function nextPrompt(recent, random = randomInt) {
  const seen = new Set(recent)
  const available = prompts.map((_, i) => i).filter(i => !seen.has(i))
  const id = available[random(available.length)]
  recent.push(id)
  if (recent.length > Math.floor(prompts.length * 0.75)) recent.shift()
  return id
}
