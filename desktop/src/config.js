'use strict';

const fs = require('node:fs');
const path = require('node:path');

const COLOR = { green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', dim: '\x1b[2m', reset: '\x1b[0m' };

function buildEpisodes(config) {
  const skip = new Set(config.skipIds);
  const episodes = [];
  for (let id = config.startId; id <= config.endId; id++) {
    if (!skip.has(id)) episodes.push({ id, url: config.base + id + config.tail });
  }
  return episodes;
}

function makeRangeKey(config) {
  return [config.startId, config.endId, [...config.skipIds].sort((a, b) => a - b).join(','), config.base, config.tail].join('|');
}

function normalize(raw, embedded) {
  const d = embedded.defaults;
  const warnings = [];
  const config = {
    startId: d.startId,
    endId: d.endId,
    skipIds: [...d.skipIds],
    base: d.base,
    tail: d.tail,
    jumpDelay: d.jumpDelay,
    maxMin: d.maxMin,
    noVideoWait: d.noVideoWait,
    mute: Boolean(d.mute),
    edgePath: '',
    allowedOrigins: [...embedded.meta.allowedOrigins]
  };

  const integer = (key, min, max, fallback) => {
    if (raw[key] === undefined) return fallback;
    const value = Number(raw[key]);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      warnings.push(`config.json 的 ${key} 无效，已使用默认值 ${fallback}`);
      return fallback;
    }
    return value;
  };

  let startId = integer('startId', 1, 2_000_000_000, d.startId);
  let endId = integer('endId', 1, 2_000_000_000, d.endId);
  if (endId < startId) {
    warnings.push('config.json 的 endId 小于 startId，已改回内置范围');
    startId = d.startId;
    endId = d.endId;
  }
  if (endId - startId > 5000) {
    warnings.push('课程 id 范围超过 5001 个，为防误配置已改回内置范围');
    startId = d.startId;
    endId = d.endId;
  }
  config.startId = startId;
  config.endId = endId;

  if (raw.skipIds !== undefined) {
    const ok = Array.isArray(raw.skipIds) && raw.skipIds.every(v => Number.isSafeInteger(Number(v)));
    if (ok) config.skipIds = raw.skipIds.map(Number);
    else warnings.push('config.json 的 skipIds 应为数字数组，已使用默认值');
  }

  if (typeof raw.base === 'string' && /^https?:\/\//i.test(raw.base)) config.base = raw.base;
  else if (raw.base !== undefined) warnings.push('config.json 的 base 不是 http(s) 地址，已使用默认值');
  if (typeof raw.tail === 'string') config.tail = raw.tail;
  else if (raw.tail !== undefined) warnings.push('config.json 的 tail 不是字符串，已使用默认值');

  config.jumpDelay = integer('jumpDelay', 0, 600000, d.jumpDelay);
  config.maxMin = integer('maxMin', 1, 1440, d.maxMin);
  config.noVideoWait = integer('noVideoWait', 0, 600000, d.noVideoWait);

  if (raw.mute !== undefined) {
    if (typeof raw.mute === 'boolean') config.mute = raw.mute;
    else warnings.push('config.json 的 mute 应为 true/false，已使用默认值');
  }
  if (typeof raw.edgePath === 'string') config.edgePath = raw.edgePath.trim();

  if (raw.allowedOrigins !== undefined) {
    if (Array.isArray(raw.allowedOrigins) && raw.allowedOrigins.length) {
      const origins = [];
      for (const item of raw.allowedOrigins) {
        try {
          const u = new URL(item);
          if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('protocol');
          origins.push(u.origin);
        } catch (e) {
          warnings.push(`config.json 的 allowedOrigins 含有无效地址: ${item}`);
        }
      }
      if (origins.length) config.allowedOrigins = [...new Set(origins)];
      else warnings.push('config.json 的 allowedOrigins 无效，已使用内置来源限制');
    } else {
      warnings.push('config.json 的 allowedOrigins 应为非空数组，已使用内置来源限制');
    }
  }

  try {
    const sample = new URL(config.base + config.startId + config.tail);
    if (sample.protocol !== 'https:' && sample.protocol !== 'http:') throw new Error('protocol');
  } catch (e) {
    warnings.push('课程地址模板无法组成合法 URL，已改回内置地址');
    config.base = d.base;
    config.tail = d.tail;
  }

  config.skipIds = [...new Set(config.skipIds)].filter(id => id >= config.startId && id <= config.endId).sort((a, b) => a - b);
  config.rangeKey = makeRangeKey(config);
  return { config, warnings };
}

function loadConfig(homeDir, embedded, log) {
  const file = path.join(homeDir, 'config.json');
  let raw = {};
  let created = false;
  if (!fs.existsSync(file)) {
    const initial = {
      startId: embedded.defaults.startId,
      endId: embedded.defaults.endId,
      skipIds: embedded.defaults.skipIds,
      edgePath: '',
      mute: Boolean(embedded.defaults.mute)
    };
    try {
      fs.writeFileSync(file, JSON.stringify(initial, null, 2) + '\n', 'utf8');
      created = true;
    } catch (e) {
      if (log) log.warn(`无法创建 config.json：${e.message}`);
    }
  } else {
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || {};
      if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('顶层必须是对象');
    } catch (e) {
      raw = {};
      if (log) log.warn(`config.json 解析失败，已使用内置配置：${e.message}`);
    }
  }

  const { config, warnings } = normalize(raw, embedded);
  if (log) {
    for (const warning of warnings) log.warn(warning);
    if (created) log.info(`已创建配置文件 ${file}`);
  }
  const episodes = buildEpisodes(config);
  if (!episodes.length) throw new Error('配置的课程区间里没有可播放的集数');
  return { config, episodes, warnings, file, created };
}

module.exports = { loadConfig, normalize, buildEpisodes, makeRangeKey };
