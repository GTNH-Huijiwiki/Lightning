package com.lightning.mod.client.meshcapture;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

import net.minecraft.client.renderer.RenderBlocks;
import net.minecraft.world.IBlockAccess;

import cpw.mods.fml.relauncher.Side;
import cpw.mods.fml.relauncher.SideOnly;

/**
 * 离屏网格捕获与「正常世界方块渲染管线」的差异整理（<strong>与具体模组无关的共性</strong>）：
 * <ol>
 * <li><strong>坐标语义</strong>：捕获循环使用结构索引格，{@link net.minecraft.world.IBlockAccess} 包装器必须同时支持「结构格 → 世界」与「已是世界格」的查询（见
 * {@link WorldDelegatingBlockAccess}）。任意在 ISBRH 里用 TE
 * 世界坐标查块的实现都会踩同一类问题。</li>
 * <li><strong>渲染状态生命周期</strong>：世界里渲染一块方块前，往往已经过渲染 pass、区块构建器、方块自身的 {@code canRenderInPass} 等对客户端状态的写入。捕获路径若只调用
 * {@link RenderBlocks#renderBlockByRenderType}，则<strong>不会自动</strong>执行这些前置步骤。凡把几何委托到<strong>另一份</strong>{@link RenderBlocks}（例如
 * {@code ThreadLocal} 单例）并在其上维护「是否允许画」之类状态的 ISBRH，在离屏调用时可能出现主线程 {@link net.minecraft.client.renderer.Tessellator}
 * 始终收不到顶点——这是<strong>管线缺口</strong>，不是某一方块 ID 的特例逻辑。</li>
 * </ol>
 * 本类在每次捕获绘制前运行已注册的 {@link Hook}，并通过 {@link #enterBlockRender(RenderBlocks)} 返回的 {@link Scope}
 * 在绘制结束（含异常路径）时恢复被临时覆写的外部渲染器状态，避免长期复用的 ThreadLocal 渲染器残留
 * {@code renderAllFaces} 或捕获期 {@code IBlockAccess} 引用。
 */
@SideOnly(Side.CLIENT)
public final class MeshCaptureRenderPreparation {

    /**
     * 在 {@link RenderBlocks#renderBlockByRenderType} 之前调用，入参即捕获使用的「主」{@link RenderBlocks}（已设好 {@code blockAccess} 等）。
     */
    public interface Hook {

        void prepare(RenderBlocks primary);
    }

    /** 一次捕获渲染前置准备的还原句柄；调用 {@link #close()} 恢复本次覆写的外部渲染器状态。 */
    public interface Scope extends AutoCloseable {

        @Override
        void close();
    }

    /** 支持在渲染结束后恢复状态的 {@link Hook} 扩展。 */
    public interface ScopedHook extends Hook {

        Scope prepareScoped(RenderBlocks primary);
    }

    public static final Scope NOOP_SCOPE = new Scope() {

        @Override
        public void close() {}
    };

    private static final List<Hook> HOOKS = new CopyOnWriteArrayList<>();

    static {
        HOOKS.add(new ReflectiveThreadLocalRenderBlocksStateHook());
    }

    private MeshCaptureRenderPreparation() {}

    /** 供模组或集成在运行时追加（应幂等、轻量）。 */
    public static void registerHook(Hook hook) {
        if (hook != null) {
            HOOKS.add(hook);
        }
    }

    /** 单测专用：移除临时注册的 Hook。 */
    static void unregisterHook(Hook hook) {
        if (hook != null) {
            HOOKS.remove(hook);
        }
    }

    /** 仅供无作用域的旧 Hook 使用。捕获绘制请使用 {@link #enterBlockRender(RenderBlocks)}。 */
    @Deprecated
    public static void beforeBlockRender(RenderBlocks primary) {
        for (Hook h : HOOKS) {
            try {
                h.prepare(primary);
            } catch (Throwable ignored) {
                // Hook 自身应健壮；失败不影响其它 Hook
            }
        }
    }

    /**
     * 进入一次方块捕获绘制作用域：运行全部已注册 Hook，并返回在 {@code finally}（或 try-with-resources）中
     * 逆序恢复状态的 {@link Scope}。
     */
    public static Scope enterBlockRender(RenderBlocks primary) {
        List<Scope> active = null;
        for (Hook h : HOOKS) {
            try {
                if (h instanceof ScopedHook) {
                    Scope s = ((ScopedHook) h).prepareScoped(primary);
                    if (s != null && s != NOOP_SCOPE) {
                        if (active == null) {
                            active = new ArrayList<Scope>(2);
                        }
                        active.add(s);
                    }
                } else {
                    h.prepare(primary);
                }
            } catch (Throwable ignored) {
                // Hook 自身应健壮；失败不影响其它 Hook
            }
        }
        if (active == null || active.isEmpty()) {
            return NOOP_SCOPE;
        }
        final List<Scope> toClose = active;
        return new Scope() {

            @Override
            public void close() {
                for (int i = toClose.size() - 1; i >= 0; i--) {
                    try {
                        toClose.get(i)
                            .close();
                    } catch (Throwable ignored) {
                        // 单个还原失败不影响其余状态还原
                    }
                }
            }
        };
    }

    /**
     * 临时覆写委托 {@link RenderBlocks} 的 {@code renderAllFaces} 与 {@code blockAccess}，并在退出作用域时还原原值。
     */
    static Scope applyDelegateRenderBlocksState(final RenderBlocks delegateRb, RenderBlocks primary) {
        if (delegateRb == null) {
            return NOOP_SCOPE;
        }
        final boolean prevRenderAllFaces = delegateRb.renderAllFaces;
        final IBlockAccess prevBlockAccess = delegateRb.blockAccess;
        delegateRb.renderAllFaces = true;
        final boolean updatedBlockAccess = primary != null && primary.blockAccess != null;
        if (updatedBlockAccess) {
            delegateRb.blockAccess = primary.blockAccess;
        }
        return new Scope() {

            @Override
            public void close() {
                delegateRb.renderAllFaces = prevRenderAllFaces;
                if (updatedBlockAccess) {
                    delegateRb.blockAccess = prevBlockAccess;
                }
            }
        };
    }

    /**
     * AE2 rv3-beta-1104 的 setPass(0) 将这三个 int 字段同时清零。只写能保存的字段，
     * 避免在其他版本上触发未知副作用，退出时也不能再调用会重置计数器的 setPass。
     */
    static final class BusPassFields {

        private final Field[] fields;

        BusPassFields(Class<?> type) {
            List<Field> found = new ArrayList<>(3);
            for (String name : new String[] { "currentPass", "renderingForPass", "itemsRendered" }) {
                try {
                    Field field = type.getDeclaredField(name);
                    int modifiers = field.getModifiers();
                    if (field.getType() == int.class && !Modifier.isStatic(modifiers) && !Modifier.isFinal(modifiers)) {
                        field.setAccessible(true);
                        found.add(field);
                    }
                } catch (NoSuchFieldException ignored) {
                    // 旧版本可能缺少辅助字段。
                }
                if (found.isEmpty()) {
                    break; // 缺少可还原的 currentPass 时跳过整个 pass 调整。
                }
            }
            fields = found.toArray(new Field[0]);
        }

        Scope apply(Object helper) throws IllegalAccessException {
            if (helper == null || fields.length == 0) {
                return NOOP_SCOPE;
            }
            int[] saved = new int[fields.length];
            for (int i = 0; i < fields.length; i++) {
                saved[i] = fields[i].getInt(helper);
            }
            Scope restore = () -> {
                for (int i = 0; i < fields.length; i++) {
                    try {
                        fields[i].setInt(helper, saved[i]);
                    } catch (IllegalAccessException ignored) {
                        // 单个字段还原失败不影响其余字段。
                    }
                }
            };
            try {
                for (Field field : fields) {
                    field.setInt(helper, 0);
                }
                return restore;
            } catch (IllegalAccessException e) {
                restore.close();
                throw e;
            }
        }
    }

    /**
     * 内置 Hook：反射探测「委托到 ThreadLocal {@link RenderBlocks} 且依赖渲染 pass 状态」的常见实现；若相关类存在则同步 pass、全侧面与
     * blockAccess，并在 {@link Scope#close()} 中恢复原值。未安装对应模组时为空操作。
     */
    private static final class ReflectiveThreadLocalRenderBlocksStateHook implements ScopedHook {

        private final Object resolveLock = new Object();
        private volatile boolean resolved;
        private Field busHelperInstancesField;
        private BusPassFields busPassFields;
        private Field busRendererInstanceField;
        private Method busRendererGetRendererMethod;

        @Override
        public void prepare(RenderBlocks primary) {
            // 旧入口没有恢复句柄，不能安全地修改 ThreadLocal 状态。
        }

        @Override
        public Scope prepareScoped(RenderBlocks primary) {
            synchronized (resolveLock) {
                if (!resolved) {
                    resolve();
                    resolved = true;
                }
            }
            Scope passScope = NOOP_SCOPE;
            if (busHelperInstancesField != null && busPassFields != null) {
                try {
                    ThreadLocal<?> tl = (ThreadLocal<?>) busHelperInstancesField.get(null);
                    if (tl != null) {
                        passScope = busPassFields.apply(tl.get());
                    }
                } catch (Throwable ignored) {
                    // 类未加载或 API 变更
                }
            }
            Scope rbScope = NOOP_SCOPE;
            if (busRendererInstanceField != null && busRendererGetRendererMethod != null) {
                try {
                    Object delegateRendererOwner = busRendererInstanceField.get(null);
                    if (delegateRendererOwner != null) {
                        Object delegateRb = busRendererGetRendererMethod.invoke(delegateRendererOwner);
                        if (delegateRb instanceof RenderBlocks) {
                            rbScope = applyDelegateRenderBlocksState((RenderBlocks) delegateRb, primary);
                        }
                    }
                } catch (Throwable ignored) {
                    // ignore
                }
            }
            if (rbScope == NOOP_SCOPE) {
                return passScope;
            }
            if (passScope == NOOP_SCOPE) {
                return rbScope;
            }
            final Scope finalRbScope = rbScope;
            final Scope finalPassScope = passScope;
            return () -> {
                try {
                    finalRbScope.close();
                } finally {
                    finalPassScope.close();
                }
            };
        }

        private void resolve() {
            try {
                Class<?> busHelper = Class.forName("appeng.client.render.BusRenderHelper");
                busHelperInstancesField = busHelper.getField("instances");
                busPassFields = new BusPassFields(busHelper);
            } catch (Throwable t) {
                busHelperInstancesField = null;
                busPassFields = null;
            }
            try {
                Class<?> busRenderer = Class.forName("appeng.client.render.BusRenderer");
                busRendererInstanceField = busRenderer.getField("INSTANCE");
                busRendererGetRendererMethod = busRenderer.getMethod("getRenderer");
            } catch (Throwable t) {
                busRendererInstanceField = null;
                busRendererGetRendererMethod = null;
            }
        }
    }
}
