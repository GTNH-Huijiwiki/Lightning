package com.lightning.mod.client.meshcapture;

import java.io.File;
import java.util.concurrent.ConcurrentLinkedQueue;

import net.minecraft.client.Minecraft;
import net.minecraft.util.ChatComponentText;

import com.lightning.mod.core.session.SceneExportTracker;

import cpw.mods.fml.common.FMLLog;
import cpw.mods.fml.relauncher.Side;
import cpw.mods.fml.relauncher.SideOnly;

/**
 * 从网络包入队导出 JSON 字节，在客户端 tick 中顺序执行 {@link MeshCaptureService#enrichAndWriteClientExport}，避免在 Netty 线程调用 GL。
 * 捕获依赖 {@code theWorld}、{@code scanBounds} 及扫描区域区块已加载；成功落盘或失败时均通过聊天与日志向玩家明确回报。
 */
@SideOnly(Side.CLIENT)
public final class MeshCaptureClient {

    private static final ConcurrentLinkedQueue<Payload> PENDING = new ConcurrentLinkedQueue<>();

    private MeshCaptureClient() {}

    public static void enqueuePayload(String fileName, byte[] utf8Json, boolean writeRaw) {
        enqueuePayload(0L, fileName, utf8Json, writeRaw);
    }

    public static void enqueuePayload(long exportId, String fileName, byte[] utf8Json, boolean writeRaw) {
        if (fileName != null && !fileName.isEmpty() && utf8Json != null && utf8Json.length > 0) {
            PENDING.offer(new Payload(exportId, fileName, utf8Json, writeRaw));
        } else if (fileName != null && !fileName.isEmpty()) {
            SceneExportTracker.markFailed(exportId, "导出数据包为空或超出传输限制");
            notifyPlayerChat("SDE 导出失败（原文件已保留）: " + fileName + " — 导出数据包为空或超出传输限制");
        }
    }

    /** 每 tick 至多处理一个文件，避免长时间卡帧。 */
    public static void tickConsumeOne() {
        Payload p = PENDING.poll();
        if (p == null) {
            return;
        }
        try {
            File written = MeshCaptureService.enrichAndWriteClientExport(p.fileName, p.utf8Json, p.writeRaw);
            SceneExportTracker.markSucceeded(p.exportId, written);
            notifyPlayerChat("SDE: 已导出场景文件: " + written.getAbsolutePath());
        } catch (Exception e) {
            SceneExportTracker.markFailed(p.exportId, e.getMessage());
            FMLLog.severe("[SDE] mesh capture enrich failed: " + p.fileName + " — " + e.getMessage());
            notifyPlayerChat("SDE 导出失败（原文件已保留）: " + p.fileName + " — " + e.getMessage());
            e.printStackTrace();
        }
    }

    private static void notifyPlayerChat(String message) {
        try {
            Minecraft mc = Minecraft.getMinecraft();
            if (mc != null && mc.thePlayer != null) {
                mc.thePlayer.addChatMessage(new ChatComponentText(message));
            }
        } catch (Throwable ignored) {
            // 非玩家会话或无客户端实例时静默跳过聊天输出
        }
    }

    private static final class Payload {

        final long exportId;
        final String fileName;
        final byte[] utf8Json;
        final boolean writeRaw;

        Payload(long exportId, String fileName, byte[] utf8Json, boolean writeRaw) {
            this.exportId = exportId;
            this.fileName = fileName;
            this.utf8Json = utf8Json;
            this.writeRaw = writeRaw;
        }
    }
}
