package com.lightning.mod.client.meshcapture;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import net.minecraft.block.Block;
import net.minecraft.client.renderer.RenderBlocks;
import net.minecraft.init.Blocks;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.world.IBlockAccess;
import net.minecraft.world.biome.BiomeGenBase;
import net.minecraftforge.common.util.ForgeDirection;

import org.junit.Test;

/**
 * {@link MeshCaptureRenderPreparation} 作用域状态恢复测试：覆写复用 {@link RenderBlocks} 的
 * {@code renderAllFaces} 与 {@code blockAccess} 后，正常退出与异常退出均必须还原原值。
 */
public class MeshCaptureRenderPreparationTest {

    private static final class BusHelper {

        private int currentPass = 1;
        private int renderingForPass = 2;
        private int itemsRendered = 17;
    }

    @Test
    public void busPassRestoresCountersAcrossNestedRendersAndExceptions() throws Exception {
        BusHelper helper = new BusHelper();
        MeshCaptureRenderPreparation.BusPassFields fields = new MeshCaptureRenderPreparation.BusPassFields(
            BusHelper.class);
        try (MeshCaptureRenderPreparation.Scope outer = fields.apply(helper)) {
            assertEquals(0, helper.currentPass);
            assertEquals(0, helper.renderingForPass);
            assertEquals(0, helper.itemsRendered);
            helper.renderingForPass = 1;
            helper.itemsRendered = 4;
            try (MeshCaptureRenderPreparation.Scope inner = fields.apply(helper)) {
                assertEquals(0, helper.renderingForPass);
                assertEquals(0, helper.itemsRendered);
                helper.currentPass = 9;
                helper.itemsRendered = 10;
                throw new IllegalStateException("simulated ISBRH failure");
            } catch (IllegalStateException expected) {
                assertEquals(0, helper.currentPass);
                assertEquals(1, helper.renderingForPass);
                assertEquals(4, helper.itemsRendered);
            }
        }
        assertEquals(1, helper.currentPass);
        assertEquals(2, helper.renderingForPass);
        assertEquals(17, helper.itemsRendered);
    }

    @Test
    public void busPassHandlesOlderHelpersWithoutLeakingState() throws Exception {
        class OlderHelper {

            private int currentPass = 1;
            private int itemsRendered = 42;
        }
        OlderHelper older = new OlderHelper();
        try (MeshCaptureRenderPreparation.Scope ignored = new MeshCaptureRenderPreparation.BusPassFields(
            OlderHelper.class).apply(older)) {
            assertEquals(0, older.currentPass);
            assertEquals(0, older.itemsRendered);
        }
        assertEquals(1, older.currentPass);
        assertEquals(42, older.itemsRendered);

        class UnknownHelper {

            private int itemsRendered = 12;
        }
        UnknownHelper unknown = new UnknownHelper();
        assertSame(
            MeshCaptureRenderPreparation.NOOP_SCOPE,
            new MeshCaptureRenderPreparation.BusPassFields(UnknownHelper.class).apply(unknown));
        assertEquals(12, unknown.itemsRendered);
    }

    private static final class StubBlockAccess implements IBlockAccess {

        @Override
        public Block getBlock(int x, int y, int z) {
            return Blocks.air;
        }

        @Override
        public TileEntity getTileEntity(int x, int y, int z) {
            return null;
        }

        @Override
        public int getLightBrightnessForSkyBlocks(int x, int y, int z, int lightValue) {
            return 0;
        }

        @Override
        public int getBlockMetadata(int x, int y, int z) {
            return 0;
        }

        @Override
        public int isBlockProvidingPowerTo(int x, int y, int z, int directionIn) {
            return 0;
        }

        @Override
        public boolean isAirBlock(int x, int y, int z) {
            return true;
        }

        @Override
        public BiomeGenBase getBiomeGenForCoords(int x, int z) {
            return null;
        }

        @Override
        public int getHeight() {
            return 256;
        }

        @Override
        public boolean extendedLevelsInChunkCache() {
            return false;
        }

        @Override
        public boolean isSideSolid(int x, int y, int z, ForgeDirection side, boolean _default) {
            return false;
        }
    }

    @Test
    public void delegateRenderBlocksRestoresPreviousStateAfterNormalRender() {
        IBlockAccess originalAccess = new StubBlockAccess();
        IBlockAccess captureAccess = new StubBlockAccess();

        RenderBlocks delegate = new RenderBlocks(originalAccess);
        delegate.renderAllFaces = false;

        RenderBlocks primary = new RenderBlocks(captureAccess);

        try (MeshCaptureRenderPreparation.Scope ignored = MeshCaptureRenderPreparation
            .applyDelegateRenderBlocksState(delegate, primary)) {
            assertTrue("作用域内 renderAllFaces 应临时置为 true", delegate.renderAllFaces);
            assertSame("作用域内 blockAccess 应临时切到捕获期主 blockAccess", captureAccess, delegate.blockAccess);
        }

        assertFalse("退出作用域后 renderAllFaces 必须恢复原值", delegate.renderAllFaces);
        assertSame("退出作用域后 blockAccess 必须恢复原值（不得残留捕获期引用）", originalAccess, delegate.blockAccess);
    }

    @Test
    public void enterBlockRenderRestoresScopedHookOnExceptionAndNormalPath() {
        final IBlockAccess originalAccess = new StubBlockAccess();
        final IBlockAccess captureAccess = new StubBlockAccess();
        final RenderBlocks delegate = new RenderBlocks(originalAccess);
        delegate.renderAllFaces = false;

        final int[] enterCount = { 0 };
        MeshCaptureRenderPreparation.ScopedHook hook = new MeshCaptureRenderPreparation.ScopedHook() {

            @Override
            public void prepare(RenderBlocks primary) {
                prepareScoped(primary);
            }

            @Override
            public MeshCaptureRenderPreparation.Scope prepareScoped(RenderBlocks primary) {
                enterCount[0]++;
                return MeshCaptureRenderPreparation.applyDelegateRenderBlocksState(delegate, primary);
            }
        };

        MeshCaptureRenderPreparation.registerHook(hook);
        try {
            RenderBlocks primary = new RenderBlocks(captureAccess);

            // 普通渲染路径
            try (MeshCaptureRenderPreparation.Scope ignored = MeshCaptureRenderPreparation.enterBlockRender(primary)) {
                assertTrue(delegate.renderAllFaces);
                assertSame(captureAccess, delegate.blockAccess);
            }
            assertFalse(delegate.renderAllFaces);
            assertSame(originalAccess, delegate.blockAccess);

            // 渲染抛异常路径
            try {
                try (MeshCaptureRenderPreparation.Scope ignored = MeshCaptureRenderPreparation
                    .enterBlockRender(primary)) {
                    assertTrue(delegate.renderAllFaces);
                    assertSame(captureAccess, delegate.blockAccess);
                    throw new IllegalStateException("simulated ISBRH failure");
                }
            } catch (IllegalStateException expected) {
                // 预期异常向外传播
            }
            assertFalse("异常路径退出后 renderAllFaces 必须恢复", delegate.renderAllFaces);
            assertSame("异常路径退出后 blockAccess 必须恢复", originalAccess, delegate.blockAccess);
            assertEquals(2, enterCount[0]);
        } finally {
            MeshCaptureRenderPreparation.unregisterHook(hook);
        }
    }
}
