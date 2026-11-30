'use strict'
/**
 * 学院统一展示/汇总顺序。
 *
 * 只在一处维护；工作台学院矩阵、收集器目标学院、汇总工作簿里的学院分表
 * 都按这个顺序排列。没有列进来的学院排在最后（再按中文名排序），避免新学院
 * 因为没登记而消失。
 */
const COLLEGE_ORDER = [
  '机械工程学院',
  '航空与飞行学院',
  '汽车工程学院',
  '电气信息工程学院',
  '光电工程学院',
  '计算机信息工程学院',
  '土木工程学院',
  '理学院',
  '化工与材料学院',
  '赫特福德学院',
]

function collegeRank(name) {
  const i = COLLEGE_ORDER.indexOf(String(name || '').trim())
  return i === -1 ? COLLEGE_ORDER.length + 100 : i
}

function sortColleges(list) {
  return (list || []).slice().sort((a, b) => {
    const ra = collegeRank(a)
    const rb = collegeRank(b)
    if (ra !== rb) return ra - rb
    return String(a || '').localeCompare(String(b || ''), 'zh-Hans-CN')
  })
}

/** 按对象里的学院字段排序（task_colleges 行、收集器学院对象等）。 */
function sortByCollege(rows, key = 'college') {
  return (rows || []).slice().sort((a, b) => {
    const ra = collegeRank(a && a[key])
    const rb = collegeRank(b && b[key])
    if (ra !== rb) return ra - rb
    return String((a && a[key]) || '').localeCompare(String((b && b[key]) || ''), 'zh-Hans-CN')
  })
}

module.exports = { COLLEGE_ORDER, collegeRank, sortColleges, sortByCollege }
