package com.lightning.mod.client.export;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.nio.ByteOrder;
import java.nio.IntBuffer;
import java.util.concurrent.atomic.AtomicReference;

import org.junit.Test;

import com.lightning.mod.client.export.TextureBlobEmbedder.GpuAtlasCache;

public class TextureBlobEmbedderTest {

    @Test
    public void switchingAtlasesReusesOneDirectBufferAndResetsItsRange() {
        GpuAtlasCache cache = new GpuAtlasCache();
        AtomicReference<IntBuffer> first = new AtomicReference<>();
        assertTrue(cache.read(1, 8, 8, first::set));
        assertTrue(cache.contains(1));
        IntBuffer pixels = first.get();
        assertTrue(pixels.isDirect());
        assertEquals(ByteOrder.nativeOrder(), pixels.order());
        pixels.position(64);

        assertTrue(cache.read(2, 8, 8, next -> {
            assertSame(pixels, next);
            assertEquals(0, next.position());
            assertEquals(64, next.remaining());
        }));
        assertFalse(cache.contains(1));
        assertTrue(cache.contains(2));
        assertTrue(cache.read(3, 4, 2, next -> {
            assertSame(pixels, next);
            assertEquals(8, next.remaining());
        }));
        assertTrue(cache.read(1, 8, 8, next -> {
            assertSame(pixels, next);
            assertEquals(64, next.remaining());
        }));
    }

    @Test
    public void failedReadInvalidatesPartialPixelsAndAllowsRetry() {
        GpuAtlasCache cache = new GpuAtlasCache();
        assertTrue(cache.read(1, 2, 2, pixels -> pixels.put(0, 1)));
        assertThrows(OutOfMemoryError.class, () -> cache.read(2, 2, 2, pixels -> {
            pixels.put(0, 2);
            throw new OutOfMemoryError("simulated readback failure");
        }));
        assertFalse(cache.contains(1));
        assertFalse(cache.contains(2));
        assertTrue(cache.read(2, 2, 2, pixels -> pixels.put(0, 3)));
        assertTrue(cache.contains(2));
    }

    @Test
    public void growsForLargerAtlasesAndRejectsInvalidByteCounts() {
        GpuAtlasCache cache = new GpuAtlasCache();
        assertTrue(cache.read(1, 2, 2, pixels -> assertEquals(4, pixels.remaining())));
        assertTrue(cache.read(2, 4, 4, pixels -> assertEquals(16, pixels.remaining())));
        assertFalse(cache.read(3, 0, 1, pixels -> fail()));
        assertFalse(cache.read(3, 32768, 16384, pixels -> fail()));
        assertFalse(cache.contains(3));
    }
}
