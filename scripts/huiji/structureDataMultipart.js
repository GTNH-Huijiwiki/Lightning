/**
 * 灰机 Data:Structures 大文件分片契约（ES5，Upload / Entry 共用）。
 * 暴露全局 WSRStructureData。
 */
/* global window */
(function (global) {
  /** 单页 edit 安全上限（字节），低于 Wiki 2048 KiB */
  var PAGE_LIMIT_BYTES = 1900 * 1024
  /** 浏览器侧允许选择的整文件上限 */
  var MAX_UPLOAD_FILE_BYTES = 10 * 1024 * 1024
  /** 新上传最多 6 个正文页。历史索引允许读取 32 个正文页。 */
  var MAX_PART_COUNT = 6
  var MAX_READ_PART_COUNT = 32
  var MULTIPART = 'Envelope/multipart'
  var PART = 'Envelope/part'

  function utf8ByteLength(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str).length
    }
    try {
      return unescape(encodeURIComponent(str)).length
    } catch (ignoreErr) {
      return str.length
    }
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n)
  }

  function normalizeBase(name) {
    var v = String(name || '').replace(/^\s+|\s+$/g, '')
    v = v.replace(/\.json$/i, '')
    v = v.replace(/\\/g, '/')
    var slash = v.lastIndexOf('/')
    if (slash >= 0) {
      v = v.slice(slash + 1)
    }
    return v
  }

  function dataPageTitle(base, suffix) {
    return 'Data:Structures/' + base + (suffix || '') + '.json'
  }

  function indexTitle(base) {
    return dataPageTitle(normalizeBase(base), '')
  }

  function partTitle(base, partIndex) {
    return dataPageTitle(normalizeBase(base), '_' + pad2(partIndex))
  }

  function isEnvelopeDoc(doc) {
    if (!doc || typeof doc !== 'object') {
      return false
    }
    return (
      doc.documentFormat === 'Envelope' ||
      (typeof doc.payload === 'string' &&
        doc.payload.length > 0 &&
        doc.meta != null &&
        typeof doc.meta === 'object')
    )
  }

  function isMultipartIndex(doc) {
    return !!(
      doc &&
      doc.documentFormat === MULTIPART &&
      typeof doc.partCount === 'number' &&
      isFinite(doc.partCount) &&
      Math.floor(doc.partCount) === doc.partCount &&
      doc.partCount > 0
    )
  }

  function jsonPageBytes(obj) {
    return utf8ByteLength(JSON.stringify(obj))
  }

  function buildPartDoc(base, partIndex, partCount, payloadSlice) {
    return {
      documentFormat: PART,
      part: partIndex,
      partCount: partCount,
      base: normalizeBase(base),
      payload: payloadSlice
    }
  }

  function maxPayloadSliceLength(base, partIndex, partCount) {
    var lo = 0
    var hi = partCount > 0 ? 1 : 0
    var payload = 'A'
    while (jsonPageBytes(buildPartDoc(base, partIndex, partCount, payload)) <= PAGE_LIMIT_BYTES) {
      hi *= 2
      payload = payload + payload
    }
    lo = Math.floor(hi / 2)
    hi = hi - 1
    while (lo < hi) {
      var mid = Math.ceil((lo + hi) / 2)
      var slice = new Array(mid + 1).join('A')
      if (jsonPageBytes(buildPartDoc(base, partIndex, partCount, slice)) <= PAGE_LIMIT_BYTES) {
        lo = mid
      } else {
        hi = mid - 1
      }
    }
    return lo
  }

  function splitPayload(base, payload) {
    var chunks = []
    var offset = 0
    var estimatedParts = Math.max(1, Math.ceil(payload.length / 500000))
    while (offset < payload.length) {
      var maxLen = maxPayloadSliceLength(base, chunks.length + 1, estimatedParts)
      if (maxLen < 1) {
        throw new Error('单分片仍超过 Wiki 页面大小上限，无法上传')
      }
      var take = Math.min(maxLen, payload.length - offset)
      var slice = payload.slice(offset, offset + take)
      while (take > 0 && jsonPageBytes(buildPartDoc(base, chunks.length + 1, estimatedParts, slice)) > PAGE_LIMIT_BYTES) {
        take -= 4
        slice = payload.slice(offset, offset + take)
      }
      if (take <= 0) {
        throw new Error('无法切分 payload')
      }
      chunks.push(slice)
      offset += take
    }
    var n = chunks.length
    var i
    var parts = []
    for (i = 0; i < n; i++) {
      parts.push(buildPartDoc(base, i + 1, n, chunks[i]))
    }
    return parts
  }

  function buildMultipartPlan(base, envelope) {
    var b = normalizeBase(base)
    var parts = splitPayload(b, envelope.payload)
    var index = {
      documentFormat: MULTIPART,
      partCount: parts.length,
      payloadEncoding: envelope.payloadEncoding || 'gzip+base64',
      meta: envelope.meta || {},
      base: b
    }
    var pages = [{ title: indexTitle(b), text: JSON.stringify(index) }]
    var i
    for (i = 0; i < parts.length; i++) {
      pages.push({
        title: partTitle(b, i + 1),
        text: JSON.stringify(parts[i])
      })
    }
    return {
      mode: 'multipart',
      base: b,
      pages: pages,
      partCount: parts.length
    }
  }

  // 只拆 payload，索引上的 meta 仍可能超限。检查所有实际 edit 正文。
  function assertUploadPageSizes(plan) {
    var i
    for (i = 0; i < plan.pages.length; i++) {
      var page = plan.pages[i]
      if (utf8ByteLength(page.text) > PAGE_LIMIT_BYTES) {
        throw new Error('页面「' + page.title + '」超过 Wiki 页面大小上限，请缩短元数据或缩小结构后重新导出。')
      }
    }
  }

  function assertPartCountWithinLimit(partCount) {
    if (partCount > MAX_PART_COUNT) {
      throw new Error(
        '结构数据过大：最多分成 ' +
          MAX_PART_COUNT +
          ' 个分片页。请缩小游戏内选区，或用工作台重新导出 Envelope 后再试。'
      )
    }
  }

  // 同步规划只检查外层形态和页大小。上传器还要在写入前解包、校验整份场景。
  function planUpload(base, doc) {
    var b = normalizeBase(base)
    if (!b) {
      throw new Error('请填写结构名称（英文/数字，对应 Data:Structures/名称.json）')
    }
    if (!doc || typeof doc !== 'object' || Object.prototype.toString.call(doc) === '[object Array]') {
      throw new Error('不是有效的 JSON 对象')
    }
    if (doc.documentFormat === PART || doc.documentFormat === MULTIPART) {
      throw new Error('请上传完整场景文件，不要单独上传索引或分片。')
    }
    var envelope = isEnvelopeDoc(doc) || 'payload' in doc || 'payloadEncoding' in doc
    if (envelope) {
      if (typeof doc.payload !== 'string' || !/\S/.test(doc.payload)) {
        throw new Error('Envelope 缺少有效的 payload 正文，请重新导出完整场景。')
      }
      if (!doc.meta || typeof doc.meta !== 'object' || Array.isArray(doc.meta) ||
          (doc.payloadEncoding !== 'gzip+base64' && doc.payloadEncoding !== 'base64(json)')) {
        throw new Error('Envelope 的 meta 或 payloadEncoding 无效，请重新导出完整场景。')
      }
      if (doc.payload.length > MAX_UPLOAD_FILE_BYTES || /[^A-Za-z0-9+/=\t\n\f\r ]/.test(doc.payload)) {
        throw new Error('Envelope 的 Base64 正文无效或过大。')
      }
    } else if ('frames' in doc) {
      // 裸结构需要 baked 终态。World / V2 可共用根表，多方块帧只引用变体。
      if (!Array.isArray(doc.frames) || !doc.frames.length || !doc.frames.every(function (frame) {
        return frame && (frame.structure || frame.variant)
      })) {
        throw new Error('Plain JSON 缺少有效的场景帧。')
      }
    } else if (doc.geometryPhase !== 'baked' || !Array.isArray(doc.cellGrid) || !doc.cellGrid.length ||
        !Array.isArray(doc.blockPalette) || !doc.blockPalette.length) {
      throw new Error('Plain JSON 缺少结构网格或帧数据，请上传完整场景文件。')
    }
    var text = JSON.stringify(doc)
    if (utf8ByteLength(text) <= PAGE_LIMIT_BYTES) {
      return { mode: 'single', base: b, pages: [{ title: indexTitle(b), text: text }], partCount: 0 }
    }
    if (envelope) {
      var plan = buildMultipartPlan(b, doc)
      assertPartCountWithinLimit(plan.partCount)
      assertUploadPageSizes(plan)
      return plan
    }
    throw new Error(
      'Plain JSON 超过 Wiki 单页上限。请用游戏/工作台导出 Envelope（gzip+base64）后再上传。'
    )
  }

  // 历史正文页可能只有 part 和 payload。若声明归属，则必须与索引一致。
  function partBelongsToIndex(indexDoc, partDoc) {
    function key(base) {
      return base.replace(/[ _]+/g, ' ').trim()
    }
    return (partDoc.documentFormat === undefined || partDoc.documentFormat === PART) &&
      (partDoc.partCount === undefined || partDoc.partCount === indexDoc.partCount) &&
      (partDoc.base === undefined || !indexDoc.base ||
        (typeof partDoc.base === 'string' && key(partDoc.base) === key(indexDoc.base)))
  }

  function mergeMultipartIndex(indexDoc, partDocs) {
    if (!indexDoc || indexDoc.documentFormat !== MULTIPART) {
      return indexDoc
    }
    if (!isMultipartIndex(indexDoc) || indexDoc.partCount > MAX_READ_PART_COUNT) {
      throw new Error('分片数量必须是 1 到 ' + MAX_READ_PART_COUNT + ' 之间的整数')
    }
    var n = indexDoc.partCount
    var sorted = partDocs.slice().sort(function (a, b) {
      return a.part - b.part
    })
    if (sorted.length !== n) {
      throw new Error('分片数量不匹配：索引 ' + n + '，实际 ' + sorted.length)
    }
    var i
    var payload = ''
    for (i = 0; i < sorted.length; i++) {
      if (sorted[i].part !== i + 1) {
        throw new Error('缺少分片 part ' + (i + 1))
      }
      if (!partBelongsToIndex(indexDoc, sorted[i])) {
        throw new Error('分片 ' + (i + 1) + ' 与索引不符')
      }
      if (typeof sorted[i].payload !== 'string' || !sorted[i].payload.length) {
        throw new Error('分片 ' + (i + 1) + ' 缺少正文')
      }
      payload += sorted[i].payload
    }
    return {
      documentFormat: 'Envelope',
      payloadEncoding: indexDoc.payloadEncoding || 'gzip+base64',
      meta: indexDoc.meta || {},
      payload: payload
    }
  }

  /**
   * 根据索引页内容决定需要拉取的分片标题；单文件返回 null。
   */
  function partTitlesFromIndex(indexDoc, base) {
    if (!isMultipartIndex(indexDoc)) {
      return null
    }
    var n = indexDoc.partCount
    if (n > MAX_READ_PART_COUNT) {
      return null
    }
    // 索引给出的相对路径是实际分片地址，不能套用上传文件名的去目录规则。
    var b = indexDoc.base || normalizeBase(base)
    if (typeof b !== 'string' || !/\S/.test(b) || /[|#\r\n]/.test(b)) return null
    var out = []
    var i
    for (i = 1; i <= n; i++) {
      out.push(dataPageTitle(b, '_' + pad2(i)))
    }
    return out
  }

  /**
   * 覆盖上传前应删除的过时分片页（不含索引页；索引由新内容覆盖 edit）。
   * @param {object|null} existingIndexDoc 已拉取的索引 JSON，不存在则为 null
   * @param {object} newPlan planUpload 结果
   * @param {number} [knownOldPartCount] 探测到的旧分片数（无索引时）
   */
  function cleanupTitlesForOverwrite(existingIndexDoc, newPlan, knownOldPartCount) {
    var deleteTitles = []
    var b = newPlan.base
    var oldCount = 0
    if (existingIndexDoc && isMultipartIndex(existingIndexDoc)) {
      oldCount = existingIndexDoc.partCount
    } else if (knownOldPartCount > 0) {
      oldCount = knownOldPartCount
    }
    if (typeof oldCount !== 'number' || !isFinite(oldCount) || Math.floor(oldCount) !== oldCount || oldCount < 0) {
      oldCount = 0
    } else if (oldCount > MAX_READ_PART_COUNT) {
      oldCount = MAX_READ_PART_COUNT
    }
    var i
    if (newPlan.mode === 'single') {
      for (i = 1; i <= oldCount; i++) {
        deleteTitles.push(partTitle(b, i))
      }
      return deleteTitles
    }
    for (i = newPlan.partCount + 1; i <= oldCount; i++) {
      deleteTitles.push(partTitle(b, i))
    }
    return deleteTitles
  }

  /**
   * 发现旧分片（无索引或索引损坏时，探测 _01.._32）。
   */
  function probeLegacyPartTitles(base, maxProbe) {
    var out = []
    var i
    var limit = Math.min(maxProbe || MAX_READ_PART_COUNT, MAX_READ_PART_COUNT)
    for (i = 1; i <= limit; i++) {
      out.push(partTitle(base, i))
    }
    return out
  }

  global.WSRStructureData = {
    PAGE_LIMIT_BYTES: PAGE_LIMIT_BYTES,
    MAX_UPLOAD_FILE_BYTES: MAX_UPLOAD_FILE_BYTES,
    MAX_PART_COUNT: MAX_PART_COUNT,
    MAX_READ_PART_COUNT: MAX_READ_PART_COUNT,
    MULTIPART: MULTIPART,
    PART: PART,
    normalizeBase: normalizeBase,
    indexTitle: indexTitle,
    partTitle: partTitle,
    dataPageTitle: dataPageTitle,
    isEnvelopeDoc: isEnvelopeDoc,
    isMultipartIndex: isMultipartIndex,
    planUpload: planUpload,
    mergeMultipartIndex: mergeMultipartIndex,
    partTitlesFromIndex: partTitlesFromIndex,
    partBelongsToIndex: partBelongsToIndex,
    cleanupTitlesForOverwrite: cleanupTitlesForOverwrite,
    probeLegacyPartTitles: probeLegacyPartTitles,
    utf8ByteLength: utf8ByteLength,
    jsonPageBytes: jsonPageBytes
  }
})(typeof window !== 'undefined' ? window : this)
