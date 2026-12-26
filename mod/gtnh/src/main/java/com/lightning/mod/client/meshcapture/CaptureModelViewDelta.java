package com.lightning.mod.client.meshcapture;

import java.nio.FloatBuffer;

import org.lwjgl.BufferUtils;
import org.lwjgl.opengl.GL11;
import org.lwjgl.util.vector.Matrix4f;
import org.lwjgl.util.vector.Vector4f;

/**
 * 「忠实复现捕获层」1.0 的 MODELVIEW 基线逆变换数学（{@code inv(M0) * M_now * v}），供两个顶点录制
 * Mixin（{@code MixinTessellatorCapture} / {@code MixinDirectTessellatorCapture}）与 TESR 录窗
 * Mixin（{@code MixinTesrDispatcherWindow}）共用同一份实现。
 * <p>
 * 为什么存在：TESR 录窗期间流入的顶点处于「窗口开启帧」的 MODELVIEW 系（相机相对世界系）下，
 * 坐标还原沿用既有动态扩展基线机制（见 {@code TileEntitySpecialRendererPostRenderStrategy} 的用法），
 * 只是改为录窗生命周期接入。抽成共享类避免两个 Mixin 各抄一份矩阵数学。
 * <p>
 * 纯观察论证：只读 GL_MODELVIEW（{@code glGetFloat} 是只读查询），不写任何 GL 状态；
 * 矩阵数学在每线程独立的 {@link ThreadLocal} 缓冲上进行，避免并发覆盖且不污染被渲染内容。
 */
public final class CaptureModelViewDelta {

    private static final class Scratch {

        final FloatBuffer mat = BufferUtils.createFloatBuffer(16);
        final FloatBuffer tmp16 = BufferUtils.createFloatBuffer(16);
        final float[] invArr = new float[16];
        final double[] xyz = new double[3];
        final Matrix4f mNow = new Matrix4f();
        final Matrix4f mInvBase = new Matrix4f();
        final Matrix4f mDelta = new Matrix4f();
        final Matrix4f mInvertSrc = new Matrix4f();
        final Matrix4f mInvertDst = new Matrix4f();
        final Vector4f vh = new Vector4f();
    }

    private static final ThreadLocal<Scratch> SCRATCH = new ThreadLocal<Scratch>() {

        @Override
        protected Scratch initialValue() {
            return new Scratch();
        }
    };

    private CaptureModelViewDelta() {}

    /** 当前线程复用的 3 元坐标临时数组（避免顶点热路径每顶点分配对象）。 */
    public static double[] scratchXyz() {
        return SCRATCH.get().xyz;
    }

    /** 当前线程复用的 16 元逆矩阵临时数组（供 TESR 录窗快照复用）。 */
    public static float[] scratchInv16() {
        return SCRATCH.get().invArr;
    }

    /**
     * 快照当前 GL_MODELVIEW 并求逆，输出列主序 16 项（供录窗开启时作为基线 {@code inv(M0)}）。
     *
     * @return false = 矩阵不可逆或快照失败（调用方应放弃基线并如实记录原始坐标）
     */
    public static boolean snapshotInverseCurrentModelView(float[] outColumnMajor16) {
        if (outColumnMajor16 == null || outColumnMajor16.length < 16) {
            return false;
        }
        try {
            Scratch s = SCRATCH.get();
            s.mat.clear();
            GL11.glGetFloat(GL11.GL_MODELVIEW_MATRIX, s.mat);
            s.mat.rewind();
            s.mInvertSrc.load(s.mat);
            if (Matrix4f.invert(s.mInvertSrc, s.mInvertDst) == null) {
                return false;
            }
            s.tmp16.clear();
            s.mInvertDst.store(s.tmp16);
            s.tmp16.flip();
            s.tmp16.get(outColumnMajor16);
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * {@code v' = inv(M0) * M_now * v}：{@code invBaselineColumnMajor16} 是窗口开启时快照的基线逆，
     * {@code M_now} 是本调用时实时读取的 GL_MODELVIEW。坐标原地写回 {@code xyzInOut}（长度 ≥3）。
     * 与 {@code MixinTessellatorCapture} 既有动态扩展路径同一份数学（Matrix4f 列主序 load/mul/transform）。
     */
    public static void transformByBaselineDelta(float[] invBaselineColumnMajor16, double[] xyzInOut) {
        Scratch s = SCRATCH.get();
        s.tmp16.clear();
        s.tmp16.put(invBaselineColumnMajor16);
        s.tmp16.flip();
        s.mInvBase.load(s.tmp16);
        s.mat.clear();
        GL11.glGetFloat(GL11.GL_MODELVIEW_MATRIX, s.mat);
        s.mat.rewind();
        s.mNow.load(s.mat);
        Matrix4f.mul(s.mInvBase, s.mNow, s.mDelta);
        s.vh.set((float) xyzInOut[0], (float) xyzInOut[1], (float) xyzInOut[2], 1.0F);
        Matrix4f.transform(s.mDelta, s.vh, s.vh);
        xyzInOut[0] = s.vh.x;
        xyzInOut[1] = s.vh.y;
        xyzInOut[2] = s.vh.z;
    }

    /**
     * 按当前活动基线对 {@code xyzInOut} 做相对 MODELVIEW 变换；若无基线且 {@code allowLinearFallback} 为真，
     * 则兜底应用当前 MODELVIEW 的左上 3×3 线性部分。
     */
    public static void transformByActiveModelView(double[] xyzInOut, boolean allowLinearFallback) {
        Scratch s = SCRATCH.get();
        if (TessellatorCaptureState.hasActiveModelViewBaseline()) {
            TessellatorCaptureState.copyActiveModelViewBaselineInverse(s.invArr);
            transformByBaselineDelta(s.invArr, xyzInOut);
            return;
        }
        if (!allowLinearFallback) {
            return;
        }
        s.mat.clear();
        GL11.glGetFloat(GL11.GL_MODELVIEW_MATRIX, s.mat);
        double preX = xyzInOut[0];
        double preY = xyzInOut[1];
        double preZ = xyzInOut[2];
        xyzInOut[0] = s.mat.get(0) * preX + s.mat.get(4) * preY + s.mat.get(8) * preZ;
        xyzInOut[1] = s.mat.get(1) * preX + s.mat.get(5) * preY + s.mat.get(9) * preZ;
        xyzInOut[2] = s.mat.get(2) * preX + s.mat.get(6) * preY + s.mat.get(10) * preZ;
    }
}
