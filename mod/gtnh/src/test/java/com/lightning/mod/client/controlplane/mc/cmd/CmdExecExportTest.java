package com.lightning.mod.client.controlplane.mc.cmd;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;

import org.junit.After;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.lightning.mod.client.controlplane.core.ArtifactStore;
import com.lightning.mod.client.controlplane.core.CpException;
import com.lightning.mod.client.controlplane.core.ErrorCodes;
import com.lightning.mod.core.export.RegistryDumpDelivery;
import com.lightning.mod.core.session.ExportSceneWriter;
import com.lightning.mod.core.session.SceneExportTracker;

public class CmdExecExportTest {

    private static final String FILE_NAME = "测试 demo.json";
    private static final String SUBMITTED = "SDE: 已提交客户端烘焙导出，文件名: " + FILE_NAME;
    private static final String ID = "\nSDE: 导出任务ID: ";
    private static final String OLD_SUBMITTED = "SDE: 已提交客户端烘焙导出（完成后写入）: ";
    private static final String OLD_WRITTEN = "SDE: 已写出场景文件: ";
    private static final byte[] PLAIN = "{\"documentFormat\":\"Plain\"}".getBytes(StandardCharsets.UTF_8);

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private ArtifactStore store;
    private ArtifactStore.Run run;

    @Before
    public void setUp() {
        clearTracker();
        store = new ArtifactStore(tmp.getRoot().toPath().resolve("runs"));
        run = store.createRun("same-name", 1L);
    }

    @After
    public void clearTracker() {
        SceneExportTracker.clearForTest();
        CommandArtifactRegistrar.clearForTest();
        RegistryDumpDelivery.clear();
    }

    @Test
    public void submissionWaitsForMatchingClientWriteEvenWhenAnotherExportHasTheSameName() throws Exception {
        SceneExportTracker.Record first = SceneExportTracker.begin(FILE_NAME);
        SceneExportTracker.Record next = SceneExportTracker.begin(FILE_NAME);
        CommandArtifactRegistrar.SceneFile scene = CmdExecAction.sceneForReply(SUBMITTED + ID + first.id(), run);
        assertEquals("cmd-exec/" + FILE_NAME, scene.relPath);
        assertEquals("场景文件 " + FILE_NAME, scene.describe());
        assertEquals(run.runId(), scene.runId);
        File written = tmp.newFile(FILE_NAME);
        Files.write(written.toPath(), PLAIN);
        SceneExportTracker.markSucceeded(next.id(), written);
        assertFalse(scene.ready());
        assertNull(scene.bytes());
        SceneExportTracker.markSucceeded(first.id(), written);
        assertTrue(scene.ready());
        assertArrayEquals(PLAIN, scene.bytes());
    }

    @Test
    public void missingOrInvalidIdCannotSelectAnotherTaskOrReadOldFile() throws Exception {
        SceneExportTracker.begin(FILE_NAME);
        SceneExportTracker.Record other = SceneExportTracker.begin("other.json");
        File old = tmp.newFile(FILE_NAME);
        Files.write(old.toPath(), PLAIN);
        for (String reply : new String[] { SUBMITTED, OLD_SUBMITTED + old, OLD_WRITTEN + old }) {
            for (String id : new String[] { "", "bad", "0", "-1", Long.toString(Long.MAX_VALUE),
                Long.toString(other.id()) }) {
                assertThrows(IllegalArgumentException.class, () -> CmdExecAction.sceneForReply(reply + ID + id, run));
            }
        }
        assertThrows(IllegalArgumentException.class, () -> CmdExecAction.sceneForReply(SUBMITTED, run));
        assertThrows(IllegalArgumentException.class, () -> CmdExecAction.sceneForReply("SDE: 无缓冲数据", run));
    }

    @Test
    public void onlyLegacyRepliesWithoutIdMayUseNameOrPathFallback() throws Exception {
        File old = tmp.newFile(FILE_NAME);
        Files.write(old.toPath(), PLAIN);
        assertTrue(CmdExecAction.sceneForReply(OLD_WRITTEN + old, run).ready());
        SceneExportTracker.Record first = SceneExportTracker.begin(FILE_NAME);
        SceneExportTracker.Record next = SceneExportTracker.begin(FILE_NAME);
        CommandArtifactRegistrar.SceneFile byName = CmdExecAction.sceneForReply(OLD_SUBMITTED + old, run);
        CommandArtifactRegistrar.SceneFile byId = CmdExecAction.sceneForReply(OLD_SUBMITTED + old + ID + first.id(), run);
        SceneExportTracker.markFailed(next.id(), "烘焙失败");
        assertTrue(byName.failed());
        assertNull(byName.bytes());
        assertFalse(byId.failed());
        assertNull(byId.bytes());
        SceneExportTracker.markSucceeded(first.id(), null);
        assertNull("未收到客户端实际路径时禁止读取服务端旧路径", byId.bytes());
    }

    @Test
    public void sequentialCommandsRetainBothArtifactsAfterManifestReload() throws Exception {
        SceneExportTracker.Record first = SceneExportTracker.begin(FILE_NAME);
        String firstPath = submit(first, false);
        assertEquals("cmd-exec/" + FILE_NAME, firstPath);
        byte[] envelope = write(first, false);
        CommandArtifactRegistrar.pump(store);
        assertEquals(1, run.artifacts().size());
        assertArtifact(run, firstPath, envelope);

        SceneExportTracker.Record second = SceneExportTracker.begin(FILE_NAME);
        String secondPath = submit(second, true);
        assertEquals("cmd-exec/export-" + second.id() + "/" + FILE_NAME, secondPath);
        byte[] plain = write(second, true);
        CommandArtifactRegistrar.pump(store);
        assertBoth(firstPath, envelope, secondPath, plain);
        assertArrayEquals(plain, Files.readAllBytes(first.writtenFile().toPath()));
    }

    @Test
    public void queuedCommandsKeepTheirOwnBytesWhenBothWritesPrecedeRegistration() throws Exception {
        SceneExportTracker.Record first = SceneExportTracker.begin(FILE_NAME);
        String firstPath = submit(first, false);
        SceneExportTracker.Record second = SceneExportTracker.begin(FILE_NAME);
        String secondPath = submit(second, true);
        assertEquals("cmd-exec/" + FILE_NAME, firstPath);
        assertEquals("cmd-exec/export-" + second.id() + "/" + FILE_NAME, secondPath);
        assertEquals(2, CommandArtifactRegistrar.size());
        assertTrue(run.artifacts().isEmpty());
        assertFalse(Files.exists(run.resolve(firstPath)));

        byte[] envelope = write(first, false);
        byte[] plain = write(second, true);
        assertEquals(first.writtenFile(), second.writtenFile());
        CommandArtifactRegistrar.pump(store);
        assertBoth(firstPath, envelope, secondPath, plain);
    }

    @Test
    public void laterTaskCanFinishFirstWithoutTakingTheFirstTasksPath() throws Exception {
        SceneExportTracker.Record first = SceneExportTracker.begin(FILE_NAME);
        String firstPath = submit(first, false);
        SceneExportTracker.Record second = SceneExportTracker.begin(FILE_NAME);
        String secondPath = submit(second, true);
        byte[] plain = write(second, true);
        CommandArtifactRegistrar.pump(store);
        assertEquals(1, CommandArtifactRegistrar.size());
        assertNull(run.artifact(firstPath));
        assertArtifact(run, secondPath, plain);
        byte[] envelope = write(first, false);
        CommandArtifactRegistrar.pump(store);
        assertBoth(firstPath, envelope, secondPath, plain);
    }

    @Test
    public void ordinaryWritesCannotTakeCommandPathsBeforeDuringOrAfterExport() throws Exception {
        String path = "cmd-exec/" + FILE_NAME;
        String alias = "action/../CMD-EXEC\\" + FILE_NAME;
        String step = "{\"schema\":\"lightning.cp-cmd-exec/1\"}";
        // role 由用例指定，不能作为命令产物的写入凭证。
        CpException err = assertThrows(CpException.class, () -> store.writeText(run, alias, step, "cmd-scene-file"));
        assertEquals(ErrorCodes.VALID_PARAM, err.code());
        SceneExportTracker.Record record = SceneExportTracker.begin(FILE_NAME);
        assertEquals(path, submit(record, false));
        assertThrows(CpException.class, () -> store.writeText(run, path, step, "action"));
        assertThrows(CpException.class, () -> store.register(run, path, 0, "wrong", "action"));
        assertTrue(run.artifacts().isEmpty());
        assertFalse(Files.exists(run.resolve(path)));
        store.writeText(run, "action/export.json", step, "action");
        byte[] bytes = write(record, false);
        CommandArtifactRegistrar.pump(store);

        assertThrows(CpException.class, () -> store.writeText(run, "./" + path, step, "action"));
        assertThrows(CpException.class, () -> store.registerArtifact(run, path, "action"));
        assertThrows(CpException.class, () -> store.writeCommandArtifact(run, path, PLAIN, "cmd-scene-file"));
        assertThrows(CpException.class, () -> store.writeCommandArtifact(run, "action/export.json", PLAIN, "cmd-scene-file"));
        assertArtifact(run, path, bytes);
        ArtifactStore reopened = new ArtifactStore(store.runsRoot());
        ArtifactStore.Run loaded = reopened.findRun(run.runId());
        assertThrows(CpException.class, () -> reopened.writeText(loaded, path, step, "action"));
        assertEquals(2, loaded.artifacts().size());
        assertArtifact(loaded, path, bytes);
        assertArrayEquals(step.getBytes(StandardCharsets.UTF_8), Files.readAllBytes(loaded.resolve("action/export.json")));
    }

    @Test
    public void registryDumpAndSameNamedSceneRemainSeparateFromStepRecords() throws Exception {
        String name = "block_registry.json";
        SceneExportTracker.Record record = SceneExportTracker.begin(name);
        CommandArtifactRegistrar.SceneFile scene = CmdExecAction.sceneForReply(
            "SDE: 已提交客户端烘焙导出，文件名: " + name + ID + record.id(), run);
        assertEquals("cmd-exec/export-" + record.id() + "/" + name, scene.relPath);
        CommandArtifactRegistrar.enqueue(scene);
        assertThrows(CpException.class, () -> store.writeText(run, scene.relPath, "step", "action"));
        assertThrows(CpException.class, () -> store.writeText(run, "cmd-exec/" + name, "step", "action"));
        ServerCommandInvoker.Result dump = new ServerCommandInvoker.Result(
            ServerCommandInvoker.STATUS_OK, "/sde dump", Arrays.asList("SDE: dump"), 1L, "Server thread", 10L, null);
        CmdExecAction.artifactsFor("dump", dump, run);
        RegistryDumpDelivery.Request request = RegistryDumpDelivery.consume();
        assertNotNull(request);
        String[] types = { "block", "material", "model" };
        for (String type : types) {
            String file = type + "_registry.json";
            assertThrows(CpException.class, () -> store.writeText(run, "cmd-exec/" + file, "step", "registry-" + type));
            Files.write(request.exportRoot().toPath().resolve(file), type.getBytes(StandardCharsets.UTF_8));
        }
        RegistryDumpDelivery.finish(request, null);
        File written = tmp.newFile(name);
        Files.write(written.toPath(), PLAIN);
        SceneExportTracker.markSucceeded(record.id(), written);
        CommandArtifactRegistrar.pump(store);
        ArtifactStore.Run loaded = new ArtifactStore(store.runsRoot()).findRun(run.runId());
        assertEquals(4, loaded.artifacts().size());
        assertArtifact(loaded, scene.relPath, PLAIN);
        for (String type : types) {
            String path = "cmd-exec/" + type + "_registry.json";
            assertThrows(CpException.class, () -> store.writeText(run, path, "step", "read"));
            assertEquals("registry-" + type, loaded.artifact(path).role());
            byte[] bytes = type.getBytes(StandardCharsets.UTF_8);
            assertEquals(ArtifactStore.sha256Hex(bytes), loaded.artifact(path).sha256());
            assertArrayEquals(bytes, Files.readAllBytes(loaded.resolve(path)));
        }
    }

    @Test
    public void missedCaptureCannotReadALaterWriteAndOtherRunsStillGetTheDefaultPath() throws Exception {
        SceneExportTracker.Record missed = SceneExportTracker.begin(FILE_NAME);
        write(missed, false);
        String oldPath = submit(missed, false);
        SceneExportTracker.Record next = SceneExportTracker.begin(FILE_NAME);
        String nextPath = submit(next, true);
        byte[] plain = write(next, true);
        CommandArtifactRegistrar.pump(store);
        assertEquals(0, CommandArtifactRegistrar.size());
        assertNull(run.artifact(oldPath));
        assertFalse(Files.exists(run.resolve(oldPath)));
        assertArtifact(run, nextPath, plain);

        run = store.createRun("another-run", 2L);
        assertEquals(oldPath, submit(SceneExportTracker.begin(FILE_NAME), false));
    }

    private String submit(SceneExportTracker.Record record, boolean raw) {
        ServerCommandInvoker.Result result = new ServerCommandInvoker.Result(
            ServerCommandInvoker.STATUS_OK,
            raw ? "/sde export raw" : "/sde export",
            Arrays.asList(SUBMITTED, "SDE: 导出任务ID: " + record.id()),
            1L, "Server thread", 10L, null);
        JsonArray declared = CmdExecAction.artifactsFor("export", result, run);
        assertEquals(1, declared.size());
        JsonObject artifact = declared.get(0).getAsJsonObject();
        assertEquals(record.id(), artifact.get("exportId").getAsLong());
        assertFalse(artifact.get("registered").getAsBoolean());
        assertTrue(artifact.get("deferred").getAsBoolean());
        return artifact.get("path").getAsString();
    }

    private byte[] write(SceneExportTracker.Record record, boolean raw) throws Exception {
        JsonObject doc = new JsonParser().parse("{\"geometryPhase\":\"baked\",\"cellGrid\":[[[0]]],"
            + "\"blockPalette\":[{\"registryId\":\"air\",\"meta\":0}]}").getAsJsonObject();
        doc.addProperty("id", "task-" + record.id());
        File file = ExportSceneWriter.writeBakedExportFile(tmp.getRoot(), FILE_NAME, doc, raw, 16777216);
        SceneExportTracker.markSucceeded(record.id(), file);
        byte[] bytes = Files.readAllBytes(file.toPath());
        assertEquals(raw ? "Plain" : "Envelope", new JsonParser().parse(new String(bytes, StandardCharsets.UTF_8))
            .getAsJsonObject().get("documentFormat").getAsString());
        return bytes;
    }

    private void assertBoth(String firstPath, byte[] first, String secondPath, byte[] second) throws Exception {
        assertEquals(0, CommandArtifactRegistrar.size());
        assertEquals(2, run.artifacts().size());
        ArtifactStore.Run reloaded = new ArtifactStore(store.runsRoot()).findRun(run.runId());
        assertEquals(2, reloaded.artifacts().size());
        assertArtifact(reloaded, firstPath, first);
        assertArtifact(reloaded, secondPath, second);
    }

    private static void assertArtifact(ArtifactStore.Run run, String path, byte[] expected) throws Exception {
        ArtifactStore.Artifact artifact = run.artifact(path);
        assertNotNull(artifact);
        assertEquals("cmd-scene-file", artifact.role());
        assertEquals(expected.length, artifact.bytes());
        assertEquals(ArtifactStore.sha256Hex(expected), artifact.sha256());
        assertArrayEquals(expected, Files.readAllBytes(run.resolve(path)));
    }
}
