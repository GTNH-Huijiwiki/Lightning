/**
 * Wiki 结构数据上传简化参考脚本（ES5）：选 JSON → 自动分片 → mw.Api 写入 Data:Structures。
 * 依赖：structureDataMultipart.js（WSRStructureData）、jQuery、mw.Api。
 * 信封使用浏览器原生 TextDecoder 和 DecompressionStream（gzip），与渲染入口一致。
 *
 * 注意：本文件为仓库内精简版，不包含线上 `零件:StructureRenderUpload.js` 的覆盖二次确认面板与
 * 封面取景台功能，请勿直接用本文件覆盖线上零件页。
 */
/* global $, mw, document, window, WSRStructureData */
;(function () {
  var SD = window.WSRStructureData
  if (!SD) {
    console.error('[StructureRenderUpload] 缺少 WSRStructureData')
    return
  }

  function log(el, msg) {
    var line = document.createElement('div')
    line.className = 'wsr-upload-log__line'
    line.textContent = msg
    el.appendChild(line)
    el.scrollTop = el.scrollHeight
  }

  function clearLog(el) {
    el.innerHTML = ''
  }

  function basenameFromFile(file) {
    if (!file || !file.name) {
      return ''
    }
    return SD.normalizeBase(file.name.replace(/\.json$/i, ''))
  }

  function validRevision(id) {
    return typeof id === 'number' && isFinite(id) && Math.floor(id) === id && id > 0
  }

  function validPartCount(n) {
    return typeof n === 'number' && isFinite(n) && n >= 1 && n <= 32 && Math.floor(n) === n
  }

  function isMissingPage(page) {
    return !!(page && (page.missing === '' || page.missing === true))
  }

  function conflictError() {
    var err = new Error('目标页面已变动，请重新检查后再确认上传。')
    err.code = 'editconflict'
    return err
  }

  // 兼容 mw.Api 的失败回调和返回 error 字段的响应。
  function requestError(code, data, fallback) {
    var err = data && data.error
    var reason = (typeof code === 'string' && code) || (err && err.code)
    if (reason === 'editconflict' || reason === 'pagedeleted' || reason === 'articleexists') {
      return conflictError()
    }
    var info = (err && err.info) || (code && code.message) || reason
    return new Error(info ? fallback + '（' + info + '）' : fallback)
  }

  function fetchIndexDoc(api, base, onOk, onErr) {
    var title = SD.indexTitle(base)
    var failed = function (code, data) {
      onErr(requestError(code, data, '无法读取 ' + title))
    }
    api
      .get({
        action: 'query',
        titles: title,
        prop: 'revisions',
        rvprop: 'ids|content',
        rvslots: 'main',
        format: 'json'
      })
      .done(function (data) {
        if (!data || data.error) {
          failed(null, data)
          return
        }
        var pages = data.query && data.query.pages
        if (!pages) {
          failed(null, data)
          return
        }
        var keys = Object.keys(pages)
        var page = keys.length === 1 ? pages[keys[0]] : null
        if (!page || typeof page !== 'object' || 'invalid' in page) {
          failed(null, data)
          return
        }
        if (isMissingPage(page)) {
          if (page.pageid > 0 || page.revisions) {
            failed(null, data)
            return
          }
          onOk(null, null)
          return
        }
        var rev = page.revisions && page.revisions[0]
        if (!rev || !validRevision(rev.revid)) {
          onErr(new Error('无法确认 ' + title + ' 的当前修订，已取消覆盖。'))
          return
        }
        var slot = rev.slots && rev.slots.main
        var content = slot && (slot['*'] || slot.content)
        if (!content) {
          onErr(new Error('无法读取 ' + title + ' 的原始结构，已取消覆盖。'))
          return
        }
        var doc
        try {
          doc = JSON.parse(content)
        } catch (parseErr) {
          onErr(new Error('无法读取 ' + title + ' 的原始结构，已取消覆盖。'))
          return
        }
        if (!doc || typeof doc !== 'object' || Object.prototype.toString.call(doc) === '[object Array]') {
          onErr(new Error('无法读取 ' + title + ' 的原始结构，已取消覆盖。'))
          return
        }
        if (doc.documentFormat === SD.PART) {
          onErr(new Error('此名称对应已有结构的分片，请换一个结构名称。'))
          return
        }
        if (doc.documentFormat === SD.MULTIPART && !validPartCount(doc.partCount)) {
          onErr(new Error('旧分片索引无效，已取消覆盖。'))
          return
        }
        onOk(doc, rev.revid)
      })
      .fail(failed)
  }

  function editPage(api, req, isIndex, onOk, onErr) {
    function failed(code, data) {
      if (!code && data && data.error && !data.error.code && data.error.info) {
        onErr(new Error(data.error.info))
        return
      }
      if (!isIndex) {
        onErr(
          new Error(
            '分片 ' + req.title + ' 写入失败，索引未更新。请检查权限或换一个未使用的名称。'
          )
        )
        return
      }
      onErr(requestError(code, data, '未能确认索引写入结果，请刷新核对后再试'))
    }
    api
      .postWithToken('csrf', req)
      .done(function (data) {
        if (data && !data.error && data.edit && data.edit.result === 'Success') {
          onOk(data.edit)
          return
        }
        failed(null, data)
      })
      .fail(failed)
  }

  function runTasksSequential(tasks, onDone, onErr) {
    var i = 0
    function next() {
      if (i >= tasks.length) {
        onDone()
        return
      }
      var task = tasks[i]
      i += 1
      task(next, onErr)
    }
    next()
  }

  function readFileAsText(file, onOk, onErr) {
    var reader = new FileReader()
    reader.onload = function () {
      onOk(String(reader.result || ''))
    }
    reader.onerror = function () {
      onErr(new Error('无法读取文件'))
    }
    reader.readAsText(file, 'UTF-8')
  }

  // 新上传器也会与缓存里的旧分片库组合使用。校验必须在此执行，不能依赖 planUpload。
  function check(ok, field) {
    if (!ok) {
      throw new Error('场景的 ' + field + ' 缺失或无效，请重新导出完整场景。')
    }
  }

  function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  }

  function hasText(value) {
    return typeof value === 'string' && /\S/.test(value)
  }

  function isNumber(value) {
    return typeof value === 'number' && isFinite(value)
  }

  function isInteger(value) {
    return isNumber(value) && Math.floor(value) === value
  }

  function truncate(value) {
    return value < 0 ? Math.ceil(value) : Math.floor(value)
  }

  function inRange(index, length) {
    return isInteger(index) && index >= 0 && index < length
  }

  function checkPalette(palette) {
    check(Array.isArray(palette) && palette.length && palette.every(function (block) {
      return isObject(block) && hasText(block.registryId)
    }), 'blockPalette')
    // RuntimeDocument 和多方块装配器均跳过下标 0；非空气放在这里会在保存时静默丢失。
    var id = palette[0].registryId
    var name = id.slice(id.indexOf(':') + 1)
    check(name === 'air' || name === 'Air', 'blockPalette[0]（必须是空气）')
  }

  // 逐格说明允许旧文件缺池（全 -1）或缺网格。空层/空行与 RuntimeDocument 的读取一致。
  function checkTooltipGrid(grid, pool) {
    if (grid == null) return
    check(Array.isArray(grid) && grid.every(function (slice) {
      return slice == null || (Array.isArray(slice) && slice.every(function (row) {
        return row == null || (Array.isArray(row) && row.every(function (index) {
          return index === -1 || (pool && inRange(index, pool.length))
        }))
      }))
    }), 'cellTooltipGrid')
  }

  // 多方块声明由 parseMultiblockDeclaration 直接读取，三个资源表只能是数组。
  // 普通帧另支持工作台保存的数字槽位对象，直接索引，不按最大键分配数组。
  function checkResources(doc, multi, root) {
    var tips = doc.tooltipPalette
    var materials = doc.materialPalette
    var blobs = doc.textureBlobs
    if (tips !== undefined && (multi || tips !== null)) {
      check(Array.isArray(tips) && tips.every(function (tip) { return typeof tip === 'string' }), 'tooltipPalette')
    }
    checkTooltipGrid(doc.cellTooltipGrid, tips || (root && root.tooltipPalette))
    if (blobs !== undefined && (multi || blobs !== null)) {
      check(Array.isArray(blobs) || (!multi && isObject(blobs) && Object.keys(blobs).every(function (key) {
        return /^\d+$/.test(key) && Number(key) < 4294967295 && typeof blobs[key] === 'string'
      })), 'textureBlobs')
    }
    if (materials === undefined || (!multi && materials === null)) return
    check(Array.isArray(materials), 'materialPalette')
    blobs = blobs || (root && root.textureBlobs)
    var hasPool = blobs && (Array.isArray(blobs) ? blobs.length : Object.keys(blobs).length)
    materials.forEach(function (entry) {
      check(isObject(entry), 'materialPalette 条目')
      if (!hasPool) return
      var index = entry.textureBlobIndex == null ? entry.texture_blob_index : entry.textureBlobIndex
      // 工作台可能混用外链和嵌入槽，早期 V2 样例的槽内还包了一层 dataBase64。
      var v2 = multi || (root || doc).format_version === '2.0'
      if (v2 && index == null && hasText(entry.locator)) return
      var slot = blobs[index]
      check(isInteger(index) && index >= 0 && (hasText(slot) ||
        (v2 && isObject(slot) && hasText(slot.dataBase64))), 'materialPalette.textureBlobIndex')
    })
  }

  function checkGrid(grid, palette) {
    check(Array.isArray(grid) && grid.length && Array.isArray(grid[0]) && grid[0].length &&
      Array.isArray(grid[0][0]) && grid[0][0].length, 'cellGrid')
    var height = grid[0].length
    var width = grid[0][0].length
    grid.forEach(function (slice) {
      check(Array.isArray(slice) && slice.length === height, 'cellGrid 层高')
      slice.forEach(function (row) {
        check(Array.isArray(row) && row.length === width, 'cellGrid 行宽')
        for (var x = 0; x < width; x++) {
          check(inRange(row[x], palette.length), 'cellGrid 方块下标')
        }
      })
    })
  }

  // 声明式多方块的网格来自骨架。校验声明和引用，不按变体展开整份网格。
  function byKey(items, key, name, allowEmpty) {
    check(Array.isArray(items) && (items.length || allowEmpty), name)
    var index = Object.create(null)
    items.forEach(function (item) {
      check(isObject(item) && hasText(item[key]) && !index[item[key]], name + '.' + key)
      index[item[key]] = item
    })
    return index
  }

  // 参考脚本独立运行，不能导入工作台模块。可选值与 multiblockDocument 的 optString /
  // optNumber 一致，缺省和 null 均合法；huijiUpload 测试用生产解析器交叉验证。
  function optionalFields(obj, path, strings, numbers) {
    strings.forEach(function (key) {
      check(obj[key] == null || typeof obj[key] === 'string', path + '.' + key)
    })
    if (numbers) numbers.forEach(function (key) {
      check(obj[key] == null || isNumber(obj[key]), path + '.' + key)
    })
  }

  function checkMap(map, name, valid) {
    check(isObject(map) && Object.keys(map).every(function (key) { return valid(map[key]) }), name)
  }

  function checkMultiblockOptions(mb, channels) {
    optionalFields(mb, 'multiblock', ['sourceClass', 'scopeOverlapNote', 'paletteSource', 'geometryEncoding'])
    optionalFields(mb.totalTierDomain, 'totalTierDomain', ['source'], ['default'])
    if (mb.tierSample != null) check(Array.isArray(mb.tierSample) && mb.tierSample.every(isNumber), 'tierSample')
    if (mb.opsLegend != null) checkMap(mb.opsLegend, 'opsLegend', hasText)
    check(mb.couplingMode == null || mb.couplingMode === 'none' || mb.couplingMode === 'clamp', 'couplingMode')
    if (mb.couplings != null) {
      check(Array.isArray(mb.couplings), 'couplings')
      mb.couplings.forEach(function (pair) {
        check(isObject(pair) && hasText(pair.id) && hasText(pair.a) && channels[pair.a] &&
          hasText(pair.b) && channels[pair.b], 'couplings 通道引用')
        check(pair.requires === 'ge' || pair.requires === 'le' || pair.requires === 'eq', 'couplings.requires')
        optionalFields(pair, 'couplings', ['kind', 'source'])
      })
    }
    if (mb.notes != null) {
      check(Array.isArray(mb.notes), 'notes')
      mb.notes.forEach(function (note) {
        check(isObject(note) && hasText(note.text), 'notes.text')
        optionalFields(note, 'notes', ['kind', 'source'])
      })
    }
    var viewer = mb.viewerSemantics
    if (viewer != null) {
      check(isObject(viewer), 'viewerSemantics')
      optionalFields(viewer, 'viewerSemantics', ['playback', 'layerPreview'])
      var coverage = viewer.runstateCoverage
      if (coverage != null) {
        check(isObject(coverage), 'viewerSemantics.runstateCoverage')
        optionalFields(coverage, 'runstateCoverage', ['kind', 'tesr'])
      }
    }
  }

  function checkRule(rule, channels, tierMax, validIndex) {
    check((rule.kind === 'setCell' || rule.kind === 'fill') &&
      (rule.phase === 'backbone' || rule.phase === 'replace' || rule.phase === 'runstate'), 'rules')
    optionalFields(rule, 'rules', ['legend', 'indexRole', 'channel'], ['x', 'y', 'z', 'index'])
    if (rule.indexAliases != null) checkMap(rule.indexAliases, 'rules.indexAliases', validIndex)
    if (rule.indexTable != null) {
      var channel = channels[rule.channel]
      check(hasText(rule.channel) && channel, 'rules.channel')
      var max = channel.domain && channel.domain.max != null ? channel.domain.max : tierMax
      check(Array.isArray(rule.indexTable) && rule.indexTable.length > max &&
        rule.indexTable.every(validIndex), 'rules.indexTable')
    } else {
      check(rule.indexRole != null ? hasText(rule.indexRole) : validIndex(rule.index), 'rules.index')
    }
    if (rule.sel != null) {
      check(isObject(rule.sel), 'rules.sel')
      ;['x', 'y', 'z'].forEach(function (axis) {
        var spec = rule.sel[axis]
        check(spec == null || isNumber(spec) || (Array.isArray(spec) && spec.every(isInteger)), 'rules.sel.' + axis)
      })
    }
    if (rule.guard != null) {
      check(isObject(rule.guard), 'rules.guard')
      var clauses = rule.guard.clauses
      if (clauses === undefined) return
      check(Array.isArray(clauses), 'rules.guard.clauses')
      clauses.forEach(function (clause) {
        check(isObject(clause) && hasText(clause.channel) && channels[clause.channel], 'rules.guard 通道引用')
        optionalFields(clause, 'rules.guard.clauses', [], ['value', 'min', 'max'])
      })
    }
  }

  // 对照 context/multiblock/values：先处理未设置的通道和域夹取，再按声明顺序做耦合。
  // 耦合可以把 b 推出它自己的域，故只检查 indexTable 的声明长度还不够。
  function effectiveValues(mb, variant) {
    var domain = mb.totalTierDomain
    var tier = Math.min(Math.max(variant.totalTier, domain.min), domain.max)
    var values = Object.create(null)
    mb.channels.forEach(function (channel) {
      var raw = variant.values && variant.values[channel.key]
      var max = channel.domain && channel.domain.max != null ? channel.domain.max : tier
      values[channel.key] = Math.max(0, Math.min(raw > 0 ? raw : tier, max))
    })
    if (mb.couplingMode === 'clamp' && mb.couplings) {
      mb.couplings.forEach(function (pair) {
        var a = values[pair.a]
        var b = values[pair.b]
        if (pair.requires === 'eq' || (pair.requires === 'ge' && a < b) ||
            (pair.requires === 'le' && a > b)) values[pair.b] = a
      })
    }
    return values
  }

  function guardMatches(guard, values) {
    var match = (guard.clauses || []).every(function (clause) {
      var v = values[clause.channel]
      if (clause.not === true) return v !== clause.value
      if (clause.min !== undefined) return v >= clause.min
      if (clause.max !== undefined) return v <= clause.max
      return v === clause.value
    })
    return guard.not === true ? !match : match
  }

  // 仅当有变体缺帧时检查初始选择。其余缺帧是解析警告，不能一概拒绝历史文件。
  // 对照 initialMultiblockSelection / assembleSelection：全通道未设置，首个运行态。
  function initialVariantKey(mb, variants, channels) {
    var domain = mb.totalTierDomain
    var tier = domain.default == null ? domain.max : truncate(domain.default)
    tier = Math.min(Math.max(tier, domain.min), domain.max)
    if (mb.tierSample && mb.tierSample.length) {
      var target = tier
      tier = mb.tierSample.reduce(function (best, sample) {
        var value = truncate(sample)
        var d = Math.abs(value - target) - Math.abs(best - target)
        return d < 0 || (d === 0 && value < best) ? value : best
      }, truncate(mb.tierSample[0]))
    }
    var state = mb.runstates[0].id
    var keys = mb.channels.map(function (c) { return c.key + ':0' })
    var exact = keys.concat(['tt:' + tier, 'runstate:' + state]).join('|')
    if (variants[exact]) return exact
    // 回落优先同运行态且全零的最近档，再按全部通道与总档位的距离选最近变体。
    var best = mb.variants[0]
    var bestDistance = Infinity
    var sameValues = false
    mb.variants.forEach(function (variant) {
      if (variant.runstate !== state) return
      var delta = 0
      Object.keys(variant.values || {}).forEach(function (key) {
        if (channels[key]) delta += Math.abs(variant.values[key])
      })
      if (sameValues && delta !== 0) return
      var distance = delta + Math.abs(variant.totalTier - tier)
      if ((delta === 0 && !sameValues) || distance < bestDistance ||
          (delta === 0 && distance === bestDistance && variant.totalTier < best.totalTier)) {
        sameValues = delta === 0
        best = variant
        bestDistance = distance
      }
    })
    return best.key
  }

  function checkMultiblock(doc) {
    var mb = doc.multiblock
    check(doc.multiblockCount === 1 && !('cellGrid' in doc) && isObject(mb) &&
      hasText(mb.id) && hasText(mb.displayName), 'multiblock')
    optionalFields(doc, 'multiblock', [], ['schemaVersion'])
    check(isObject(mb.totalTierDomain) && isInteger(mb.totalTierDomain.min) &&
      isInteger(mb.totalTierDomain.max), 'totalTierDomain')
    var channels = byKey(mb.channels, 'key', 'channels', true)
    byKey(mb.channels, 'id', 'channels', true)
    byKey(mb.channels, 'name', 'channels', true)
    mb.channels.forEach(function (channel) {
      optionalFields(channel, 'channels', ['slot', 'axis', 'unit', 'valueSemantics', 'domainSource'], ['min', 'max'])
      check((channel.enum === null || hasText(channel.enum)) &&
        (channel.domain === undefined || (isObject(channel.domain) &&
          (channel.domain.max == null || isInteger(channel.domain.max)))) &&
        (channel.kind === 'replace' || (channel.kind === 'hatch' && channel.slider !== true) ||
          (channel.kind === 'size' && isInteger(channel.min) && isInteger(channel.max))), 'channels')
    })
    checkMultiblockOptions(mb, channels)
    byKey(mb.runstates, 'id', 'runstates')
    mb.runstates.forEach(function (state) { check(hasText(state.name), 'runstates.name') })
    var backbone = mb.backbone
    check(isObject(backbone) && backbone.kind === 'sizeSteps' && hasText(backbone.sizeChannel) &&
      Array.isArray(backbone.sizeSteps) && backbone.sizeSteps.length, 'backbone')
    if (mb.channels.some(function (c) { return c.kind === 'size' })) {
      check(channels[backbone.sizeChannel] && channels[backbone.sizeChannel].kind === 'size', 'sizeChannel')
    }
    checkPalette(doc.blockPalette)
    function validIndex(index) { return inRange(index, doc.blockPalette.length) }
    backbone.sizeSteps.forEach(function (step) {
      check(isObject(step) && hasText(step.channel), 'sizeSteps')
      optionalFields(step, 'sizeSteps', [], ['layers'])
      if (step.roles != null) checkMap(step.roles, 'sizeSteps.roles', validIndex)
      checkGrid(step.cellGrid, doc.blockPalette)
      // 读取器只警告声明尺寸与网格不一致，以网格为准。
      check(isInteger(step.d) && isInteger(step.hh) && isInteger(step.w), 'sizeSteps 尺寸')
    })
    var rules = byKey(mb.rules, 'id', 'rules')
    mb.rules.forEach(function (rule) {
      checkRule(rule, channels, mb.totalTierDomain.max, validIndex)
    })
    var variants = byKey(mb.variants, 'key', 'variants')
    mb.variants.forEach(function (variant) {
      check(isInteger(variant.totalTier) && hasText(variant.runstate), 'variants')
      if (variant.values !== undefined) checkMap(variant.values, 'variants.values', isInteger)
    })
    var framed = Object.create(null)
    doc.frames.forEach(function (frame) {
      check(!('ops' in frame) && hasText(frame.variant) && variants[frame.variant] &&
        inRange(frame.stepIndex, backbone.sizeSteps.length) && Array.isArray(frame.rules), '多方块帧')
      optionalFields(frame, 'frames', ['runstate', 'label'], ['durationMs'])
      framed[frame.variant] = true
      var step = backbone.sizeSteps[frame.stepIndex]
      var values
      frame.rules.forEach(function (ref) {
        var id = isObject(ref) ? ref.id : ref
        check(hasText(id) && rules[id], '多方块帧规则引用')
        if (isObject(ref)) optionalFields(ref, 'frames.rules', [], ['order'])
        var rule = rules[id]
        if (rule.guard || rule.indexTable) values = values || effectiveValues(mb, variants[frame.variant])
        if (rule.guard && !guardMatches(rule.guard, values)) return
        check(rule.kind !== 'fill' || rule.sel != null, 'rules.sel')
        if (rule.indexTable) {
          check(inRange(values[rule.channel], rule.indexTable.length), 'rules.indexTable 有效档位')
        } else if (rule.indexRole != null) {
          check(step.roles && validIndex(step.roles[rule.indexRole]), 'rules.indexRole（当前骨架阶）')
        }
      })
    })
    if (Object.keys(framed).length !== mb.variants.length) {
      check(framed[initialVariantKey(mb, variants, channels)], '初始变体的帧')
    }
  }

  function checkScene(doc, meta) {
    check(isObject(doc) && (doc.documentFormat === undefined || doc.documentFormat === 'Plain') &&
      !('payload' in doc) && !('payloadEncoding' in doc), 'Plain 正文')
    // 与 readEnvelopeLayers 一致，信封 id 只取 meta。旧导出可把 geometryPhase
    // 放在 meta，documentShape 也可能留在正文。网格和帧必须来自正文。
    if (meta) {
      check(!('frames' in meta || 'cellGrid' in meta || 'blockPalette' in meta ||
        'multiblock' in meta || 'multiblockCount' in meta || 'payload' in meta ||
        'payloadEncoding' in meta), 'Envelope.meta')
    }
    var id = meta ? meta.id : doc.id
    var version = meta && 'format_version' in meta ? meta.format_version : doc.format_version
    var phase = meta && 'geometryPhase' in meta ? meta.geometryPhase : doc.geometryPhase
    var shape = meta && 'documentShape' in meta ? meta.documentShape : doc.documentShape
    var multi = shape === 'multiblock'
    // 参考读取路径：声明解析消费原始内层，运行文档消费合并后的资源表。
    var resources = doc
    if (meta && ('cellTooltipGrid' in meta || 'tooltipPalette' in meta ||
        'textureBlobs' in meta || 'materialPalette' in meta)) {
      if (multi) checkResources(doc, true)
      resources = { format_version: version }
      ;['cellTooltipGrid', 'tooltipPalette', 'textureBlobs', 'materialPalette'].forEach(function (key) {
        resources[key] = key in meta ? meta[key] : doc[key]
      })
    }
    checkResources(resources, multi)
    if (!('frames' in doc)) {
      // 形态判别器先于单结构解析器运行，裸文档也会读取 meta.documentShape。
      check(!multi && !(shape === undefined && doc.meta && doc.meta.documentShape === 'multiblock') &&
        version !== '2.0' && phase === 'baked' &&
        !('cellTypes' in doc || 'worldGrid' in doc), 'geometryPhase / frames')
      checkPalette(doc.blockPalette)
      checkGrid(doc.cellGrid, doc.blockPalette)
      return
    }
    check(Array.isArray(doc.frames) && doc.frames.length, 'frames')
    var annotations = meta && 'annotations' in meta ? meta.annotations : doc.annotations
    var labels = meta && 'labels' in meta ? meta.labels : doc.labels
    check((annotations == null || Array.isArray(annotations)) && (labels == null || Array.isArray(labels)),
      'annotations / labels')
    var indices = Object.create(null)
    doc.frames.forEach(function (frame, i) {
      check(isObject(frame), 'frames[' + i + ']')
      var index = frame.index === undefined ? i : frame.index
      check(isInteger(index) && index >= 0 && !indices[index], 'frames[' + i + '].index')
      indices[index] = true
    })
    if (multi) {
      checkMultiblock(doc)
      return
    }
    check(version === '2.0' || (!version && typeof id === 'string'), 'World.id / format_version')
    if (doc.blockPalette !== undefined) checkPalette(doc.blockPalette)
    doc.frames.forEach(function (frame, i) {
      var st = frame.structure
      check(isObject(st) && (st.geometryPhase === undefined || st.geometryPhase === 'baked') &&
        !('cellTypes' in st || 'worldGrid' in st), 'frames[' + i + '].structure')
      if (st.blockPalette !== undefined) checkPalette(st.blockPalette)
      checkResources(st, false, resources)
      var palette = st.blockPalette || doc.blockPalette
      check(palette, 'frames[' + i + '].blockPalette')
      checkGrid(st.cellGrid, palette)
    })
    if ('cellGrid' in doc) checkGrid(doc.cellGrid, doc.blockPalette || doc.frames[0].structure.blockPalette)
  }

  // 与 Web 的 envelopeLimits 一致，按解压所得 UTF-8 字节数计。不能仅按 gzip 尾部
  // 的长度分配，也不能在流正常结束并校验尾部之前接受已读出的 JSON。
  var MAX_BODY_BYTES = 128 * 1024 * 1024

  function readGzip(bytes, decoder) {
    if (!window.DecompressionStream || !window.Blob || !window.Blob.prototype.stream) {
      throw new Error('当前浏览器不能校验 gzip，请更新浏览器或上传 Plain JSON。')
    }
    var stream = new window.Blob([bytes]).stream().pipeThrough(new window.DecompressionStream('gzip'))
    var reader = stream.getReader()
    var total = 0
    var text = ''
    function readNext() {
      return reader.read().then(function (chunk) {
        if (chunk.done) {
          reader.releaseLock()
          return parseBody(text + decoder.decode())
        }
        total += chunk.value.byteLength
        if (total > MAX_BODY_BYTES) {
          reader.cancel()
          throw new Error('Envelope 解压后超过 128 MiB 上限。')
        }
        try {
          text += decoder.decode(chunk.value, { stream: true })
        } catch (e) {
          reader.cancel()
          throw new Error('Envelope 正文不是有效的 UTF-8 文本。')
        }
        return readNext()
      }, function () {
        throw new Error('Envelope 的 gzip 正文损坏或不完整。')
      })
    }
    return readNext()
  }

  function parseBody(text) {
    try {
      return JSON.parse(text)
    } catch (e) {
      throw new Error('Envelope 正文不是有效的 JSON，请重新导出完整场景。')
    }
  }

  function validateUpload(doc) {
    check(isObject(doc), 'JSON 对象')
    if (doc.documentFormat === SD.PART || doc.documentFormat === SD.MULTIPART) {
      throw new Error('请上传完整场景文件，不要单独上传索引或分片。')
    }
    if (doc.documentFormat !== 'Envelope' && !('payload' in doc || 'payloadEncoding' in doc)) {
      checkScene(doc)
      return
    }
    check(!('frames' in doc || 'cellGrid' in doc) && isObject(doc.meta) && (doc.payloadEncoding === 'gzip+base64' ||
      doc.payloadEncoding === 'base64(json)') && hasText(doc.payload) &&
      doc.payload.length <= SD.MAX_UPLOAD_FILE_BYTES, 'Envelope')
    if (!window.atob || !window.TextDecoder) {
      throw new Error('当前浏览器不能校验 Envelope，请更新浏览器或上传 Plain JSON。')
    }
    var binary
    try {
      binary = window.atob(doc.payload)
    } catch (e) {
      throw new Error('Envelope 的 Base64 正文无效。')
    }
    var bytes = new Uint8Array(binary.length)
    for (var i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i)
    var decoder = new window.TextDecoder('utf-8', { fatal: true })
    // 两种历史标记共用读取路径。gzip 魔数不是合法的 UTF-8 JSON 开头。
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      return readGzip(bytes, decoder).then(function (inner) { checkScene(inner, doc.meta) })
    }
    checkScene(parseBody(decoder.decode(bytes)), doc.meta)
  }

  function planFile(base, file, onOk, onErr) {
    readFileAsText(file, function (text) {
      var doc
      try {
        doc = JSON.parse(text)
      } catch (e) {
        onErr(new Error('JSON 解析失败：' + e.message))
        return
      }
      Promise.resolve(doc).then(validateUpload).then(function () {
        var plan = SD.planUpload(base, doc)
        // 旧版分片库只为正文留预算，meta 过大时最终索引仍会超限。必须在查询/建片前整批检查。
        plan.pages.forEach(function (page) {
          if (SD.utf8ByteLength(page.text) > SD.PAGE_LIMIT_BYTES) {
            throw new Error('页面「' + page.title + '」超过 Wiki 页面大小上限，请缩短元数据或缩小结构后重新导出。')
          }
        })
        return plan
      }).then(onOk, onErr)
    }, onErr)
  }

  // 页 ID 和返回顺序都不对应请求顺序。按规范化标题逐一匹配，只有明确 missing 才能创建。
  function assertPartsAvailable(query, titles) {
    var uncertain = new Error('无法确认全部分片页是否可用，已取消上传。请刷新后重试。')
    var pages = query && query.pages
    if (!pages || typeof pages !== 'object' || Object.keys(pages).length !== titles.length) throw uncertain
    function key(title) {
      if (!hasText(title)) throw uncertain
      return title.replace(/[ _]+/g, ' ').trim()
    }
    var aliases = Object.create(null)
    if (query.normalized !== undefined) {
      if (!Array.isArray(query.normalized)) throw uncertain
      query.normalized.forEach(function (pair) {
        if (!isObject(pair)) throw uncertain
        var from = key(pair.from)
        if (from in aliases) throw uncertain
        aliases[from] = key(pair.to)
      })
    }
    var byTitle = Object.create(null)
    Object.keys(pages).forEach(function (id) {
      var page = pages[id]
      if (!isObject(page) || 'invalid' in page) throw uncertain
      var name = key(page.title)
      if (name in byTitle) throw uncertain
      byTitle[name] = page
    })
    titles.forEach(function (title) {
      var name = aliases[key(title)] || key(title)
      var page = byTitle[name]
      if (!page) throw uncertain
      delete byTitle[name]
      if (!isMissingPage(page)) {
        throw new Error('分片页「' + title + '」已存在，请换一个未使用的结构名称。')
      }
      if (page.pageid > 0 || page.revisions) throw uncertain
    })
  }

  function publishPlan(api, plan, revisionId, logEl, onProgress, onDone, onErr) {
    // 固定的旧式分片标题必须只创建（createonly），且不删除旧分片；最后才发布索引。
    // 任一分片或索引冲突失败时，读者继续使用原索引，不会丢失历史分片。
    var pages = plan.pages.slice(1).concat([plan.pages[0]])
    var tasks = []
    if (plan.pages.length > 1) {
      tasks.push(function (next, fail) {
        var titles = plan.pages.slice(1).map(function (page) { return page.title })
        function failed(code, data) {
          fail(requestError(code, data, '无法检查分片页，已取消上传'))
        }
        api.get({ action: 'query', titles: titles.join('|'), format: 'json' })
          .done(function (data) {
            if (!data || data.error) {
              failed(null, data)
              return
            }
            try {
              assertPartsAvailable(data.query, titles)
            } catch (err) {
              fail(err)
              return
            }
            next()
          })
          .fail(failed)
      })
    }
    var i
    for (i = 0; i < pages.length; i++) {
      ;(function (page, idx, isIndex) {
        tasks.push(function (next, fail) {
          var step = idx + '/' + pages.length
          onProgress('上传 ' + step)
          if (logEl) {
            log(logEl, '[' + step + '] ' + page.title)
          }
          var sum =
            plan.mode === 'single'
              ? 'StructureRender：上传结构数据'
              : 'StructureRender：上传结构数据（' + step + '）'
          var req = {
            action: 'edit',
            title: page.title,
            text: page.text,
            summary: sum,
            format: 'json'
          }
          if (isIndex && revisionId !== null) {
            req.baserevid = revisionId
            req.nocreate = 1
          } else {
            req.createonly = 1
          }
          editPage(api, req, isIndex, function () {
            next()
          }, fail)
        })
      })(pages[i], i + 1, i === pages.length - 1)
    }
    runTasksSequential(tasks, onDone, onErr)
  }

  function runUpload(options, onDone, onErr) {
    var file = options.file
    var base = SD.normalizeBase(options.baseName || basenameFromFile(file))
    var overwrite = options.overwrite !== false
    var logEl = options.logEl
    var onProgress = options.onProgress || function () {}
    var api = options.api || new mw.Api()

    if (logEl) {
      clearLog(logEl)
    }

    if (file.size > SD.MAX_UPLOAD_FILE_BYTES) {
      onErr(
        new Error(
          '文件不能超过 10 MB（当前约 ' +
            Math.ceil(file.size / (1024 * 1024)) +
            ' MB）。请缩小选区后重新导出。'
        )
      )
      return
    }

    if (logEl) {
      log(logEl, '读取文件…')
    }

    planFile(
      base,
      file,
      function (plan) {
        if (logEl) {
          if (plan.mode === 'single') {
            log(logEl, '将单页上传（' + plan.pages[0].title + '）')
          } else {
            log(logEl, '将分 ' + plan.partCount + ' 片上传')
          }
        }

        fetchIndexDoc(api, base, function (idx, revisionId) {
          if (options.expectedRevision !== undefined && options.expectedRevision !== revisionId) {
            onErr(conflictError())
            return
          }
          if (idx && !overwrite) {
            onErr(
              new Error(
                '已存在 ' +
                  SD.indexTitle(base) +
                  '。勾选「覆盖已有数据」后再上传，或换一个结构名称。'
              )
            )
            return
          }
          if (idx && revisionId === null) {
            onErr(new Error('无法确认原页面修订号，已取消覆盖'))
            return
          }
          if (idx && idx.documentFormat === SD.MULTIPART) {
            if (!validPartCount(idx.partCount)) {
              onErr(new Error('旧分片索引无效，已取消覆盖'))
              return
            }
            if (plan.mode === 'multipart') {
              onErr(new Error('同名分片仍在使用。请换一个新结构名称，或缩小文件后改为单页。'))
              return
            }
          }
          publishPlan(
            api,
            plan,
            revisionId,
            logEl,
            onProgress,
            function () {
              if (logEl) {
                log(logEl, '完成。词条请使用 data-wsr-structure="' + base + '"')
              }
              onDone({ plan: plan, base: base })
            },
            onErr
          )
        }, onErr)
      },
      onErr
    )
  }

  function injectUploadStyles() {
    if (document.getElementById('wsr-upload-style')) {
      return
    }
    var s = document.createElement('style')
    s.id = 'wsr-upload-style'
    s.textContent =
      '.wsr-upload{max-width:40em;font-size:14px;line-height:1.5}' +
      '.wsr-upload__title{margin:0 0 .5em}' +
      '.wsr-upload__hint{color:#444;margin:0 0 1em}' +
      '.wsr-upload__field{display:block;margin:12px 0}' +
      '.wsr-upload__field span{display:block;font-weight:600;margin-bottom:4px}' +
      '.wsr-upload__base{width:100%;padding:8px;box-sizing:border-box}' +
      '.wsr-upload__check{display:block;margin:12px 0}' +
      '.wsr-upload__btn{padding:10px 20px;font-size:16px;cursor:pointer}' +
      '.wsr-upload__status{margin:12px 0;font-weight:600}' +
      '.wsr-upload-log{margin-top:12px;padding:12px;background:#1a1a1a;color:#e8e8e8;' +
      'font:12px/1.45 monospace;max-height:240px;overflow:auto;border-radius:6px}'
    document.head.appendChild(s)
  }

  function mountUploadPanel(root) {
    injectUploadStyles()
    root.innerHTML =
      '<div class="wsr-upload">' +
      '<h2 class="wsr-upload__title">结构数据上传</h2>' +
      '<p class="wsr-upload__hint">选择游戏或工作台导出的 JSON（单文件不超过 10 MB；过大时最多自动分成 6 个分片页）。小于约 1.9 MB 将整页上传。上传完成后在词条使用 <code>data-wsr-structure="名称"</code> 即可。</p>' +
      '<label class="wsr-upload__field"><span>结构名称</span><input type="text" class="wsr-upload__base" placeholder="例如 PseudoBiosphere" /></label>' +
      '<label class="wsr-upload__field"><span>JSON 文件</span><input type="file" accept=".json,application/json" class="wsr-upload__file" /></label>' +
      '<label class="wsr-upload__check"><input type="checkbox" class="wsr-upload__overwrite" checked /> 覆盖已有同名数据（推荐）</label>' +
      '<button type="button" class="wsr-upload__btn">开始上传</button>' +
      '<p class="wsr-upload__status" aria-live="polite"></p>' +
      '<div class="wsr-upload-log"></div>' +
      '</div>'

    var baseInput = root.querySelector('.wsr-upload__base')
    var fileInput = root.querySelector('.wsr-upload__file')
    var overwriteInput = root.querySelector('.wsr-upload__overwrite')
    var btn = root.querySelector('.wsr-upload__btn')
    var statusEl = root.querySelector('.wsr-upload__status')
    var logEl = root.querySelector('.wsr-upload-log')

    fileInput.addEventListener('change', function () {
      if (fileInput.files && fileInput.files[0] && !baseInput.value.replace(/^\s+|\s+$/g, '')) {
        baseInput.value = basenameFromFile(fileInput.files[0])
      }
    })

    btn.addEventListener('click', function () {
      if (!fileInput.files || !fileInput.files[0]) {
        statusEl.textContent = '请先选择 JSON 文件'
        return
      }
      if (!mw || !mw.Api) {
        statusEl.textContent = '请在已登录的灰机 Wiki 页面中使用，并启用 StructureRenderUpload 小工具'
        return
      }
      btn.disabled = true
      statusEl.textContent = '上传中，请勿关闭页面…'
      runUpload(
        {
          file: fileInput.files[0],
          baseName: baseInput.value,
          overwrite: overwriteInput.checked,
          logEl: logEl,
          onProgress: function (msg) {
            statusEl.textContent = msg
          }
        },
        function () {
          statusEl.textContent = '上传成功'
          btn.disabled = false
        },
        function (err) {
          statusEl.textContent = '失败：' + (err && err.message ? err.message : String(err))
          log(logEl, '错误：' + statusEl.textContent)
          btn.disabled = false
        }
      )
    })
  }

  window.StructureRenderUpload = {
    runUpload: runUpload,
    mountUploadPanel: mountUploadPanel
  }

  $(function () {
    var root = document.getElementById('wsr-structure-upload-root')
    if (root) {
      mountUploadPanel(root)
    }
  })
})()
