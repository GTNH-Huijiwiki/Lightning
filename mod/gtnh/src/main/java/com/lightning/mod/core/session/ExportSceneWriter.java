package com.lightning.mod.core.session;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.lightning.mod.client.export.SceneEnvelopeBuilder;

/**
 * 场景文件（{@code StructureData} / {@code World}）的<b>唯一</b>合并与序列化实现。
 *
 * <h2>为什么必须有它（D2 的机械保证）</h2>
 *
 * 搬迁前「把内存帧写成场景文件」这件事只有一处实现：{@link ExportSession#exportToFile()}。
 * 两条通道都要能写出场景文件——
 *
 * <ul>
 * <li><b>命令通道</b>：{@code cmd.exec {command:"/sde export"}} → 服务端线程 → 写
 * {@code structure_exports/<name>.json}（既有行为，逐字节不变）；</li>
 * <li><b>API 通道</b>：{@code export.scene} → 客户端 tick 线程 → 写 run 目录
 * {@code export/<name>.json} 并登记哈希清单。</li>
 * </ul>
 *
 * 「同语义经 API 与经命令执行结果一致」若靠两份实现去对齐，就退化成约定而不是事实。
 * 因此本类把「帧集合 → 文档对象」与「文档对象 → 磁盘字节」两段抽成唯一实现，两条通道都调它，
 * 差别只有 {@code outDir} 与 {@link Shape} 两个入参。
 *
 * <h2>{@link Shape}：形态统一的显式化</h2>
 *
 * 搬迁前 {@code exportToFile()} 的形态判据是<b>帧号的隐函数</b>：
 * {@code frameJson.size()==1 && containsKey(0)} 才写「纯 scan 中间态」（单结构文档），否则写
 * {@code {id,mode,frames[],playback}}（World 多帧文档）。后果是「{@code /sde setframe 5} 之后 record 一次」
 * 会产出多帧文档形态——调用方<b>无法从参数预知</b>产物是哪种文件，「单场景文件」与「多帧」
 * 各自绿却可能不是同一种文件（假绿）。
 *
 * <p>
 * 本类把形态做成<b>显式枚举</b>，并规定各通道的口径：
 *
 * <table>
 * <caption>形态口径</caption>
 * <tr>
 * <th>{@link Shape}</th>
 * <th>规则</th>
 * <th>谁用</th>
 * </tr>
 * <tr>
 * <td>{@link Shape#AUTO}</td>
 * <td>既有隐函数（{@code {0}} → 单结构；否则 World）</td>
 * <td><b>仅</b>命令通道 {@code /sde export}，用于逐字节保留既有行为（老入口处置）</td>
 * </tr>
 * <tr>
 * <td>{@link Shape#WORLD}</td>
 * <td>恒 {@code {id,mode,frames[],playback}}，<b>单帧即 N=1 的多帧文档</b></td>
 * <td>cp 通道 {@code export.scene} 的<b>默认</b>——两种形态因此是同一种文件</td>
 * </tr>
 * <tr>
 * <td>{@link Shape#STRUCTURE}</td>
 * <td>恒裸单结构文档（该帧的 scan/baked 根）</td>
 * <td>cp 通道显式指定 {@code shape:"structure"}（需要裸 {@code StructureData} 的消费方）</td>
 * </tr>
 * </table>
 *
 * <p>
 * <b>两态的实质差异（自述里必须写清，不能只写「形态不同」）</b>：World 分支在客户端烘焙阶段会做
 * {@code liftBlockPaletteToRoot}（跨帧调色板全局去重、{@code cellGrid} 重映射为全局下标、帧内
 * {@code blockPalette} 被移除），而单结构分支不做。因此 {@code shape:"structure"} 的产物
 * <b>不做</b>跨帧调色板提升——它是「只有一帧时的裸形态」，与 World 形态不可互替。
 *
 * <h2>确定性（产物可复算）</h2>
 *
 * 本类不写任何时间戳、绝对路径或 runId 进产物<b>正文</b>；{@code provenance} 只在调用方显式传入时
 * 出现（cp 通道传，命令通道不传 → 既有产物逐字节不变）。帧序恒按帧号升序（{@code TreeMap} 语义），
 * 与录制顺序无关。
 */
public final class ExportSceneWriter {

    /** 单结构文档的默认 mode（与既有 {@code StructureScan} 一致）。 */
    public static final String MODE_MULTIBLOCK = "multiblock";

    /** {@code playback.loop} 的既定事实值：本期恒 false（本期明写不作为缺陷）。 */
    public static final boolean PLAYBACK_LOOP = false;

    /** {@code playback.defaultFrameIndex} 的既定值。 */
    public static final int PLAYBACK_DEFAULT_FRAME_INDEX = 0;

    /** provenance 的 schema 标识。 */
    public static final String SCHEMA_PROVENANCE = "lightning.scene-export-provenance/1";

    /** provenance 在产物里的键名（World 形态进 meta，单结构形态进根）。 */
    public static final String FIELD_PROVENANCE = "provenance";

    /** 逐帧来源标识的键名（供「同会话同缓冲」判据检测跨次拼接）。 */
    public static final String FIELD_EXPORT_ID = "exportId";

    private static final Gson GSON = new GsonBuilder().setPrettyPrinting()
        .create();

    private static final Gson COMPACT = new Gson();

    private ExportSceneWriter() {}

    /** 产物形态（见类注释）。 */
    public enum Shape {

        /** 既有隐函数（仅命令通道用于逐字节兼容）。 */
        AUTO("auto"),
        /** 恒 World 多帧文档（cp 通道默认）。 */
        WORLD("world"),
        /** 恒裸单结构文档。 */
        STRUCTURE("structure");

        private final String id;

        Shape(String id) {
            this.id = id;
        }

        /** 自述/结果里的稳定字符串。 */
        public String id() {
            return id;
        }

        /** 解析形态名；未知返回 null（调用方负责报 CP-VALID-002）。 */
        public static Shape parse(String s) {
            if (s == null) {
                return null;
            }
            String v = s.trim()
                .toLowerCase(java.util.Locale.ROOT);
            for (Shape x : values()) {
                if (x.id.equals(v)) {
                    return x;
                }
            }
            return null;
        }

        /** 全部合法取值（自述用）。 */
        public static String choices() {
            StringBuilder sb = new StringBuilder();
            for (Shape x : values()) {
                if (sb.length() > 0) {
                    sb.append(" | ");
                }
                sb.append(x.id);
            }
            return sb.toString();
        }
    }

    /** 一次合并的元数据（文档根上的身份字段）。 */
    public static final class Meta {

        /** {@code id}。 */
        public String structureId = "structuredata.exported";
        /** {@code label}。 */
        public String label;
        /** {@code author}。 */
        public String author = "server";
        /**
         * {@code gtnhVersion}：<b>GTNH 整合包版本</b>（dreamcraft 声明）；缺席为空串。
         *
         * <p>
         * 语义固定，不会回退成 GregTech 版本 —— 那个事实在 {@link #gtVersion}。
         */
        public String gtnhVersion = "";
        /** {@code gtVersion}：<b>GregTech 版本</b>（独立读数）；gregtech 缺席为空串。 */
        public String gtVersion = "";
        /** {@code description}（null → 产物里是 JSON null，与既有行为一致）。 */
        public String description;
    }

    /**
     * 帧集合 → 文档对象（<b>唯一</b>实现；调用方给出的帧 JSON 必须已并入逐格备注）。
     *
     * @param meta       文档身份字段
     * @param frames     帧号 → 该帧 JSON 文本（升序语义由调用方保证；本方法按 {@code TreeMap} 迭代）
     * @param shape      形态（{@link Shape#AUTO} 保留既有隐函数）
     * @param provenance 溯源对象；null = 不写（命令通道走这条 ⇒ 既有产物逐字节不变）
     * @param exportId   写进每个 {@code frames[i]} 的来源标识；null = 不写（命令通道）
     * @return 文档对象（尚未烘焙、尚未信封化）
     * @throws IllegalArgumentException 帧集为空，或 {@link Shape#STRUCTURE} 但帧数 ≠ 1
     */
    public static JsonObject buildDocument(Meta meta, Map<Integer, String> frames, Shape shape, JsonObject provenance,
        String exportId) {
        if (frames == null || frames.isEmpty()) {
            throw new IllegalArgumentException("无缓冲数据，请先 record");
        }
        Meta m = meta == null ? new Meta() : meta;
        Shape s = shape == null ? Shape.AUTO : shape;
        Map<Integer, String> ordered = new TreeMap<Integer, String>(frames);

        if (s == Shape.AUTO) {
            s = ordered.size() == 1 && ordered.containsKey(Integer.valueOf(0)) ? Shape.STRUCTURE : Shape.WORLD;
        }

        if (s == Shape.STRUCTURE) {
            if (ordered.size() != 1) {
                throw new IllegalArgumentException(
                    "shape=structure 要求恰好一帧（当前 " + ordered.size() + " 帧）；多帧请用 shape=world");
            }
            Map.Entry<Integer, String> only = ordered.entrySet()
                .iterator()
                .next();
            JsonObject root = parseOrThrow(only.getValue());
            if (provenance != null) {
                root.add(FIELD_PROVENANCE, provenance);
            }
            if (exportId != null) {
                root.addProperty(FIELD_EXPORT_ID, exportId);
            }
            return root;
        }

        // ---- World 多帧文档 ----
        JsonObject world = new JsonObject();
        world.addProperty("id", m.structureId);
        world.addProperty("mode", MODE_MULTIBLOCK);
        world.addProperty("label", m.label != null ? m.label : m.structureId);
        world.addProperty("author", m.author);
        world.addProperty("gtnhVersion", m.gtnhVersion);
        // 两条版本事实各自独立：gtnhVersion 只表示整合包版本（缺席即空串），GT 版本只走 gtVersion
        world.addProperty("gtVersion", m.gtVersion);
        world.add(
            "description",
            m.description == null ? JsonNull.INSTANCE : new com.google.gson.JsonPrimitive(m.description));
        world.add("tooltipPalette", new JsonArray());

        JsonArray out = new JsonArray();
        JsonParser parser = new JsonParser();
        for (Map.Entry<Integer, String> e : ordered.entrySet()) {
            JsonObject fr = new JsonObject();
            fr.addProperty("index", e.getKey());
            fr.add(
                "structure",
                parser.parse(e.getValue())
                    .getAsJsonObject());
            if (exportId != null) {
                fr.addProperty(FIELD_EXPORT_ID, exportId);
            }
            out.add(fr);
        }
        world.add("frames", out);

        JsonObject playback = new JsonObject();
        playback.addProperty("loop", PLAYBACK_LOOP);
        playback.addProperty("defaultFrameIndex", PLAYBACK_DEFAULT_FRAME_INDEX);
        world.add("playback", playback);

        if (provenance != null) {
            world.add(FIELD_PROVENANCE, provenance);
        }
        if (exportId != null) {
            // 根级 exportId：Envelope 化时它会进 meta（SceneEnvelopeBuilder 的 frames 分支），
            // 因此消费方解包后仍能读到「这份产物是哪一次导出写的」——帧内那份用于逐帧配对。
            world.addProperty(FIELD_EXPORT_ID, exportId);
        }
        return world;
    }

    /**
     * 文档对象 → 磁盘字节（<b>唯一</b>实现）。
     *
     * @param document 已烘焙的终态文档（World 或裸 StructureData）
     * @param raw      true = 明文 {@code documentFormat:Plain}；false = gzip+base64 {@code Envelope}
     * @return 要写盘的 UTF-8 字节
     */
    public static byte[] serialize(JsonObject document, boolean raw) {
        if (document == null) {
            throw new IllegalArgumentException("document 不能为 null");
        }
        if (raw) {
            JsonObject plain = document;
            plain.addProperty("documentFormat", "Plain");
            return GSON.toJson(plain)
                .getBytes(StandardCharsets.UTF_8);
        }
        JsonObject envelope = SceneEnvelopeBuilder.toEnvelope(document);
        return COMPACT.toJson(envelope)
            .getBytes(StandardCharsets.UTF_8);
    }

    /** 保留给本机工作台的内部工作区文件名（无后缀），禁止作为场景导出名覆盖。 */
    public static final String RESERVED_WORKSPACE_BASE_NAME = "_sde_workspace";

    /** 保留给注册表转储协议的内部握手文件名（无后缀），禁止作为场景导出名覆盖。 */
    public static final String RESERVED_PENDING_DUMP_BASE_NAME = "pending_dump";

    /**
     * 唯一导出文件名（无后缀）校验入口：服务端落盘、会话设置、客户端烘焙与工作台读取共用同一口径。
     *
     * <p>
     * 拒绝空白、首尾空白、尾随点号（否则拼 {@code .json} 后变成 {@code ..json}，且 Windows 不允许尾随点号）、
     * {@code ..}、路径分隔符、冒号、控制字符以及内部保留名（{@code _sde_workspace} / {@code pending_dump}）。
     * 允许中文等合法 UTF-8 字符与中间单点（如 {@code v1.0}）。
     *
     * @param baseNameNoExt 文件名（不含 {@code .json} 后缀与目录段）
     * @return 原文件名
     * @throws IllegalArgumentException 文件名非法或命中内部保留名
     */
    public static String requireSafeBaseName(String baseNameNoExt) {
        if (baseNameNoExt == null || baseNameNoExt.trim()
            .isEmpty()) {
            throw new IllegalArgumentException("输出文件名不能为空");
        }
        if (!baseNameNoExt.equals(baseNameNoExt.trim())) {
            throw new IllegalArgumentException("非法输出文件名（禁止首尾空白）: " + baseNameNoExt);
        }
        if (".".equals(baseNameNoExt) || "..".equals(baseNameNoExt) || baseNameNoExt.contains("..")) {
            throw new IllegalArgumentException("非法输出文件名（禁止 ..）: " + baseNameNoExt);
        }
        if (baseNameNoExt.endsWith(".")) {
            throw new IllegalArgumentException("非法输出文件名（禁止以 '.' 结尾）: " + baseNameNoExt);
        }
        for (int i = 0; i < baseNameNoExt.length(); i++) {
            char c = baseNameNoExt.charAt(i);
            if (c == '/' || c == '\\' || c == ':' || c == '\0' || c < 0x20 || c == 0x7F) {
                throw new IllegalArgumentException("非法输出文件名（禁止路径分隔符、冒号或控制字符）: " + baseNameNoExt);
            }
        }
        String lower = baseNameNoExt.toLowerCase(Locale.ROOT);
        if (RESERVED_WORKSPACE_BASE_NAME.equals(lower) || RESERVED_PENDING_DUMP_BASE_NAME.equals(lower)) {
            throw new IllegalArgumentException("非法输出文件名（保留内部文件名）: " + baseNameNoExt);
        }
        return baseNameNoExt;
    }

    /** 兼容别名：等价于 {@link #requireSafeBaseName(String)}。 */
    public static String requireSafeFileName(String name) {
        return requireSafeBaseName(name);
    }

    /** 由无后缀名称生成并校验最终 {@code .json} 导出文件名（服务端与客户端唯一同源入口）。 */
    public static String safeExportJsonFileName(String baseNameNoExt) {
        return requireSafeBaseName(baseNameNoExt) + ".json";
    }

    /**
     * 校验完整导出文件名（含 {@code .json} 后缀）：去后缀后走 {@link #requireSafeBaseName(String)}，
     * 保证服务端接受的任意名称在客户端烘焙与工作台读取侧必定通过。
     */
    public static String requireSafeExportJsonFileName(String fileName) {
        if (fileName == null || !fileName.endsWith(".json")) {
            throw new IllegalArgumentException("非法导出文件名（必须以 .json 结尾）: " + fileName);
        }
        String stem = fileName.substring(0, fileName.length() - ".json".length());
        requireSafeBaseName(stem);
        return fileName;
    }

    /**
     * 在目录边界内以同目录临时文件原子写入 {@code .json} 文件，并拒绝写入已存在的符号链接目标。
     */
    public static File writeJsonFile(File outDir, String jsonFileName, byte[] bytes) throws IOException {
        if (outDir == null) {
            throw new IOException("产物目录为 null");
        }
        String safeFileName = requireSafeExportJsonFileName(jsonFileName);
        Path baseDir = outDir.toPath()
            .toAbsolutePath()
            .normalize();
        Files.createDirectories(baseDir);
        Path realBase = baseDir.toRealPath();
        Path target = realBase.resolve(safeFileName)
            .normalize();
        if (!target.startsWith(realBase) || !realBase.equals(target.getParent())) {
            throw new IOException("目标路径越出产物目录: " + safeFileName);
        }
        if (Files.exists(target, LinkOption.NOFOLLOW_LINKS) && Files.isSymbolicLink(target)) {
            throw new IOException("拒绝写入符号链接目标: " + safeFileName);
        }
        Path tmp = Files.createTempFile(realBase, ".sde-export-", ".tmp");
        boolean moved = false;
        try {
            Files.write(tmp, bytes == null ? new byte[0] : bytes);
            if (Files.exists(target, LinkOption.NOFOLLOW_LINKS) && Files.isSymbolicLink(target)) {
                throw new IOException("拒绝覆盖符号链接目标: " + safeFileName);
            }
            try {
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
            }
            moved = true;
        } finally {
            if (!moved) {
                try {
                    Files.deleteIfExists(tmp);
                } catch (IOException ignored) {
                    // 尽力清理临时文件
                }
            }
        }
        return target.toFile();
    }

    /**
     * 两段导出终态落盘实现：先在内存中完成 Plain/Envelope 序列化与 Envelope 体积上限校验，
     * 通过后再以同目录临时文件原子替换目标文件（并拒绝写入符号链接），避免编码超限或异常破坏同名旧成品。
     */
    public static File writeBakedExportFile(File exportDir, String fileName, JsonObject bakedRoot, boolean writeRaw,
        int maxEnvelopeBodyBytes) throws IOException {
        if (bakedRoot == null) {
            throw new IllegalArgumentException("bakedRoot 不能为 null");
        }
        String safeFileName = requireSafeExportJsonFileName(fileName);
        String serialized;
        if (writeRaw) {
            bakedRoot.addProperty("documentFormat", "Plain");
            serialized = GSON.toJson(bakedRoot);
        } else {
            JsonObject envelope = SceneEnvelopeBuilder.toEnvelope(bakedRoot, maxEnvelopeBodyBytes);
            serialized = COMPACT.toJson(envelope);
        }
        return writeJsonFile(exportDir, safeFileName, serialized.getBytes(StandardCharsets.UTF_8));
    }

    /**
     * 写盘（不登记；登记是 cp 侧 {@code ArtifactStore} 的职责）。
     *
     * @param outDir        产物目录（调用方给出：命令通道传 {@code structure_exports}，cp 传 run 目录内子目录）
     * @param fileNameNoExt 文件名（无后缀）
     * @param bytes         内容
     * @return 实际写出的文件绝对路径
     * @throws IOException 目录创建或写入失败
     */
    public static File writeTo(File outDir, String fileNameNoExt, byte[] bytes) throws IOException {
        return writeJsonFile(outDir, safeExportJsonFileName(fileNameNoExt), bytes);
    }

    /** 写 UTF-8 文本（既有 {@code ExportSession.writeUtf8} 的同口径实现）。 */
    public static File writeTextTo(File outDir, String fileNameNoExt, String text) throws IOException {
        byte[] utf8 = (text == null ? "" : text).getBytes(StandardCharsets.UTF_8);
        return writeJsonFile(outDir, safeExportJsonFileName(fileNameNoExt), utf8);
    }

    /**
     * 构造溯源对象（cp 通道用；命令通道不传 ⇒ 产物正文逐字节不变）。
     *
     * <p>
     * 用途是「同会话同缓冲」的<b>机械判据</b>：同一个产物内全部帧的 {@code exportId} 必须一致，
     * {@code recordedFrames[]} 与 {@code frameSha256[]} 必须同长同序、且来自同一个 {@code bufferGeneration}
     * 快照。跨会话/跨次动作拼接出的产物会在这些字段上自相矛盾（见
     * {@code docs/contracts/format-scene-file.md} §6）。
     *
     * @param exportId         本次导出的稳定标识（{@code <runId>#<name>}）
     * @param runId            cp run 标识（命令通道为 null）
     * @param shape            产物形态
     * @param bufferGeneration 取快照时的缓冲世代号
     * @param recordedFrames   帧号（升序）
     * @param frameSha256      与 recordedFrames 同序的逐帧内容 sha256（口径见 {@code export.session}）
     * @param inSession        快照时的会话开关
     * @param selection        选区对象（可为 null）
     */
    public static JsonObject provenance(String exportId, String runId, Shape shape, long bufferGeneration,
        int[] recordedFrames, String[] frameSha256, boolean inSession, JsonObject selection) {
        return provenance(
            exportId,
            runId,
            shape,
            bufferGeneration,
            recordedFrames,
            frameSha256,
            inSession,
            selection,
            null);
    }

    /**
     * 构造溯源对象（含<b>录制世界身份</b>）。
     *
     * <p>
     * {@code captureWorld} 是 {@code {folder, dimension}}：帧缓冲里每帧的录制世界身份（见
     * {@link CaptureWorldIdentity}）。它让「这份产物是哪一帧在哪个世界录的」与哈希一样成为
     * <b>产物内可读的事实</b>——改造前 {@code frameSha256} 只哈希缓冲内的 scan 文本，
     * 产物内容随导出时刻的世界变化而哈希不变，消费方无从察觉。
     *
     * @param captureWorld 录制世界身份对象（{@code {folder, dimension}}）；null = 不写（命令通道与
     *                     既有单测走这条 ⇒ 产物正文逐字节不变）
     */
    public static JsonObject provenance(String exportId, String runId, Shape shape, long bufferGeneration,
        int[] recordedFrames, String[] frameSha256, boolean inSession, JsonObject selection, JsonObject captureWorld) {
        JsonObject o = new JsonObject();
        o.addProperty("schema", SCHEMA_PROVENANCE);
        o.addProperty("exportId", exportId);
        o.addProperty("runId", runId);
        o.addProperty("shape", shape == null ? Shape.AUTO.id() : shape.id());
        o.addProperty("bufferGeneration", bufferGeneration);
        o.addProperty("inSession", inSession);
        JsonArray fr = new JsonArray();
        if (recordedFrames != null) {
            for (int f : recordedFrames) {
                fr.add(new com.google.gson.JsonPrimitive(Integer.valueOf(f)));
            }
        }
        o.add("recordedFrames", fr);
        JsonObject hashes = new JsonObject();
        if (recordedFrames != null && frameSha256 != null) {
            int n = Math.min(recordedFrames.length, frameSha256.length);
            for (int i = 0; i < n; i++) {
                hashes.addProperty(Integer.toString(recordedFrames[i]), frameSha256[i]);
            }
        }
        o.add("frameSha256", hashes);
        if (selection != null) {
            o.add("selection", selection);
        }
        if (captureWorld != null) {
            // 录制世界身份进 provenance（产物内可读，不依赖日志）
            o.add(CaptureWorldIdentity.FIELD, captureWorld);
        }
        return o;
    }

    /** 深拷贝（避免把已入库的对象交给下游继续改写）。 */
    public static JsonObject copy(JsonObject src) {
        return new JsonParser().parse(src.toString())
            .getAsJsonObject();
    }

    /** 紧凑序列化（供结果字段与日志；不做缩进）。 */
    public static String compact(JsonElement e) {
        return COMPACT.toJson(e);
    }

    private static JsonObject parseOrThrow(String text) {
        try {
            return new JsonParser().parse(text)
                .getAsJsonObject();
        } catch (RuntimeException e) {
            throw new IllegalArgumentException("帧 JSON 不是对象: " + e, e);
        }
    }
}
