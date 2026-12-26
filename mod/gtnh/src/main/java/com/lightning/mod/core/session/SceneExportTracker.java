package com.lightning.mod.core.session;

import java.io.File;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;

/**
 * 追踪命令/工具发起的「服务端扫描 → 客户端烘焙落盘」两段导出生命周期。
 *
 * <p>
 * 每一次导出提交都分配全局单调递增的 {@code exportId}，并随网络包一路透传到客户端完成/失败回调，
 * 按 {@code exportId} 精确关联（不再按文件名 FIFO 猜测），用于保证集成服同名导出具备三条不变式：
 * <ol>
 * <li>服务端只将扫描中间态通过内存发送，不提前覆写 {@code structure_exports/<name>.json}，
 * 客户端烘焙或编码失败时旧成品原样保留；</li>
 * <li>{@link com.lightning.mod.client.controlplane.mc.cmd.CommandArtifactRegistrar.SceneFile}
 * 借助本追踪器区分「本次导出已原子落盘」与「磁盘上残留的是旧成品」，避免把保留下来的旧文件误登记为新产物；</li>
 * <li>当同文件名存在多次导出且前一次回报缺失或乱序到达时，绝不会把后一次导出的结果错误结算给前一次任务。</li>
 * </ol>
 */
public final class SceneExportTracker {

    public enum State {
        PENDING,
        SUCCEEDED,
        FAILED
    }

    public static final class Record {

        private final long id;
        private final String fileName;
        private volatile State state = State.PENDING;
        private volatile File writtenFile;
        private volatile String error;
        private Consumer<File> onWritten;

        Record(long id, String fileName) {
            this.id = id;
            this.fileName = fileName;
        }

        public long id() {
            return id;
        }

        public String fileName() {
            return fileName;
        }

        public State state() {
            return state;
        }

        public File writtenFile() {
            return writtenFile;
        }

        public String error() {
            return error;
        }

        /**
         * 在客户端写入前订阅，成功时同步读取该任务的成品。完成后再订阅无法保证路径仍指向
         * 本次写入，因此不补发。追踪表在回调后释放订阅，不长期持有文件内容。
         */
        public synchronized void onWritten(Consumer<File> listener) {
            if (state == State.PENDING) {
                onWritten = onWritten == null ? listener : onWritten.andThen(listener);
            }
        }

        synchronized void succeed(File file) {
            if (this.state != State.PENDING) {
                return;
            }
            this.writtenFile = file;
            this.error = null;
            if (onWritten != null) {
                try {
                    onWritten.accept(file);
                } catch (RuntimeException ignored) {
                    // 控制面读取失败不能改变客户端已经写入成功的事实。
                }
                onWritten = null;
            }
            this.state = State.SUCCEEDED;
        }

        synchronized void fail(String message) {
            if (this.state != State.PENDING) {
                return;
            }
            this.error = message == null || message.isEmpty() ? "导出失败" : message;
            onWritten = null;
            this.state = State.FAILED;
        }
    }

    private static final int MAX_TRACKED_RECORDS = 512;
    private static final int MAX_TRACKED_FILES = 256;

    private static final Object LOCK = new Object();
    private static final AtomicLong SEQ = new AtomicLong(1L);
    private static final Map<Long, Record> RECORDS_BY_ID = new LinkedHashMap<Long, Record>(64, 0.75f, true) {

        private static final long serialVersionUID = 1L;

        @Override
        protected boolean removeEldestEntry(Map.Entry<Long, Record> eldest) {
            return size() > MAX_TRACKED_RECORDS;
        }
    };
    private static final Map<String, Record> LATEST_BY_FILE = new LinkedHashMap<String, Record>(32, 0.75f, true) {

        private static final long serialVersionUID = 1L;

        @Override
        protected boolean removeEldestEntry(Map.Entry<String, Record> eldest) {
            return size() > MAX_TRACKED_FILES;
        }
    };

    private SceneExportTracker() {}

    /** 服务端提交一次客户端烘焙导出前调用，分配唯一 {@code exportId} 并登记 PENDING 记录。 */
    public static Record begin(String fileName) {
        if (fileName == null || fileName.isEmpty()) {
            return null;
        }
        long id = SEQ.getAndIncrement();
        Record rec = new Record(id, fileName);
        synchronized (LOCK) {
            RECORDS_BY_ID.put(Long.valueOf(id), rec);
            LATEST_BY_FILE.put(fileName, rec);
        }
        return rec;
    }

    /** 按显式导出任务 ID 精确查询记录（{@code exportId <= 0} 或不存在时返回 null）。 */
    public static Record findById(long exportId) {
        if (exportId <= 0L) {
            return null;
        }
        synchronized (LOCK) {
            return RECORDS_BY_ID.get(Long.valueOf(exportId));
        }
    }

    /** 发包异常回滚：将指定记录标记为 FAILED（不影响同文件名的其他导出任务）。 */
    public static void markSendFailed(Record rec, String error) {
        if (rec == null) {
            return;
        }
        rec.fail(error);
    }

    /** 查询指定文件名的最新导出记录（仅作旧回退/诊断用，精确关联请优先使用 {@link #findById(long)}）。 */
    public static Record latest(String fileName) {
        if (fileName == null || fileName.isEmpty()) {
            return null;
        }
        synchronized (LOCK) {
            return LATEST_BY_FILE.get(fileName);
        }
    }

    /** 客户端完成最终文件原子落盘后调用，按显式 {@code exportId} 精确结算对应记录。 */
    public static void markSucceeded(long exportId, File writtenFile) {
        Record rec = findById(exportId);
        if (rec != null) {
            rec.succeed(writtenFile);
        }
    }

    /** 客户端烘焙或 Envelope 编码失败（未覆盖最终文件）后调用，按显式 {@code exportId} 精确结算对应记录。 */
    public static void markFailed(long exportId, String error) {
        Record rec = findById(exportId);
        if (rec != null) {
            rec.fail(error);
        }
    }

    /** 单测专用：清空全部追踪状态。 */
    public static void clearForTest() {
        synchronized (LOCK) {
            RECORDS_BY_ID.clear();
            LATEST_BY_FILE.clear();
        }
    }
}
