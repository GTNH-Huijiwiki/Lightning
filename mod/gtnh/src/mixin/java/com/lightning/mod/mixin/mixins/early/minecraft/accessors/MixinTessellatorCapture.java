package com.lightning.mod.mixin.mixins.early.minecraft.accessors;

import net.minecraft.client.renderer.Tessellator;

import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

import com.lightning.mod.client.meshcapture.CaptureModelViewDelta;
import com.lightning.mod.client.meshcapture.TessellatorCaptureState;

/**
 * Records vertices into {@link TessellatorCaptureState} while a capture block is active.
 * <p>
 * 1.0：MODELVIEW 变换门从「旧动态扩展相位」放宽为「旧动态扩展相位或 新通道窗口基线」
 * （{@link TessellatorCaptureState#isModelViewTransformArmed()}）——两路径互斥，旧路径行为不变。
 * 与 {@code MixinDirectTessellatorCapture} 的去重论证：GTNHLib {@code DirectTessellator} <strong>覆写</strong>
 * {@code addVertex}，覆写方法的调用不会进入基类方法体，故基类注入对 DirectTessellator 天然不触发，
 * 两条录制路径不可能重复计数。
 */
@Mixin(Tessellator.class)
public abstract class MixinTessellatorCapture {

    @Shadow
    private int rawBufferIndex;

    @Shadow
    private int[] rawBuffer;

    @Shadow
    private boolean hasTexture;

    @Shadow
    private boolean hasBrightness;

    @Shadow
    private boolean hasColor;

    @Shadow
    private double xOffset;

    @Shadow
    private double yOffset;

    @Shadow
    private double zOffset;

    /** {@link Tessellator#startDrawing(int)} 写入；{@code GL_QUADS=7}、{@code GL_TRIANGLES=4}（LWJGL2） */
    @Shadow
    private int drawMode;

    @Inject(method = "addVertex", at = @At("TAIL"))
    private void sde$afterAddVertex(double x, double y, double z, CallbackInfo ci) {
        if (!TessellatorCaptureState.isRecording() || !this.hasTexture) {
            return;
        }
        int base = this.rawBufferIndex - 8;
        if (base < 0) {
            return;
        }
        double[] xyz = CaptureModelViewDelta.scratchXyz();
        xyz[0] = Float.intBitsToFloat(this.rawBuffer[base]);
        xyz[1] = Float.intBitsToFloat(this.rawBuffer[base + 1]);
        xyz[2] = Float.intBitsToFloat(this.rawBuffer[base + 2]);
        if (TessellatorCaptureState.isModelViewTransformArmed()) {
            CaptureModelViewDelta.transformByActiveModelView(xyz, true);
        }
        double u = Float.intBitsToFloat(this.rawBuffer[base + 3]);
        double v = Float.intBitsToFloat(this.rawBuffer[base + 4]);
        int color = this.hasColor ? this.rawBuffer[base + 5] : 0xFFFFFFFF;
        int brightness = this.hasBrightness ? this.rawBuffer[base + 7] : 0;
        TessellatorCaptureState.onVertexRecorded(
            xyz[0],
            xyz[1],
            xyz[2],
            u,
            v,
            brightness,
            color,
            this.xOffset,
            this.yOffset,
            this.zOffset,
            this.drawMode);
    }
}
