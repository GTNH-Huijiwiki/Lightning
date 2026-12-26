package com.lightning.mod.network.packet;

import cpw.mods.fml.common.network.ByteBufUtils;
import cpw.mods.fml.common.network.simpleimpl.IMessage;
import io.netty.buffer.ByteBuf;

/**
 * 将服务端内存构造的场景 JSON（{@code geometryPhase=scan}）全文及显式导出任务 ID 发给客户端，
 * 由客户端 Tessellator 烘焙并合并几何后原子写出终态 {@code geometryPhase=baked}
 * （含 {@code blockPalette}、{@code materialPalette}）至 {@code structure_exports}。
 */
public class PacketEnrichExportedScene implements IMessage {

    public static final int MAX_PAYLOAD = 64 * 1024 * 1024;

    /** 对应 {@link com.lightning.mod.core.session.SceneExportTracker.Record#id()}，用于按任务 ID 精确结算。 */
    public long exportId;
    public String fileName;
    public byte[] utf8Json;
    /** {@code true}：客户端落盘 Raw；{@code false}：Compact 信封（默认）。 */
    public boolean writeRaw;

    public PacketEnrichExportedScene() {}

    public PacketEnrichExportedScene(String fileName, byte[] utf8Json, boolean writeRaw) {
        this(0L, fileName, utf8Json, writeRaw);
    }

    public PacketEnrichExportedScene(long exportId, String fileName, byte[] utf8Json, boolean writeRaw) {
        this.exportId = exportId;
        this.fileName = fileName;
        this.utf8Json = utf8Json;
        this.writeRaw = writeRaw;
    }

    @Override
    public void fromBytes(ByteBuf buf) {
        fileName = ByteBufUtils.readUTF8String(buf);
        exportId = buf.readLong();
        writeRaw = buf.readBoolean();
        int n = buf.readInt();
        if (n < 0 || n > MAX_PAYLOAD) {
            utf8Json = new byte[0];
            return;
        }
        utf8Json = new byte[n];
        buf.readBytes(utf8Json);
    }

    @Override
    public void toBytes(ByteBuf buf) {
        ByteBufUtils.writeUTF8String(buf, fileName == null ? "" : fileName);
        buf.writeLong(exportId);
        buf.writeBoolean(writeRaw);
        int n = utf8Json == null ? 0 : utf8Json.length;
        buf.writeInt(n);
        if (n > 0) {
            buf.writeBytes(utf8Json);
        }
    }
}
