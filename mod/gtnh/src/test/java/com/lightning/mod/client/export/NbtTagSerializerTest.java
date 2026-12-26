package com.lightning.mod.client.export;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import net.minecraft.nbt.NBTBase;
import net.minecraft.nbt.NBTTagCompound;
import net.minecraft.nbt.NBTTagDouble;
import net.minecraft.nbt.NBTTagInt;
import net.minecraft.nbt.NBTTagList;
import net.minecraft.nbt.NBTTagString;

import org.junit.Test;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

/**
 * {@link NbtTagSerializer} 针对非 Compound 的 {@link NBTTagList} 与嵌套标签序列化验证。
 */
public class NbtTagSerializerTest {

    private static final Gson GSON = new GsonBuilder()
        .registerTypeHierarchyAdapter(NBTBase.class, new NbtTagSerializer())
        .create();

    @Test
    public void serializesNonCompoundTagListsAccurately() {
        NBTTagCompound root = new NBTTagCompound();

        NBTTagList strings = new NBTTagList();
        strings.appendTag(new NBTTagString("alpha"));
        strings.appendTag(new NBTTagString("beta"));
        root.setTag("strings", strings);

        NBTTagList ints = new NBTTagList();
        ints.appendTag(new NBTTagInt(42));
        ints.appendTag(new NBTTagInt(-7));
        root.setTag("ints", ints);

        NBTTagList doubles = new NBTTagList();
        doubles.appendTag(new NBTTagDouble(1.5d));
        doubles.appendTag(new NBTTagDouble(2.25d));
        root.setTag("doubles", doubles);

        JsonElement el = GSON.toJsonTree(root, NBTBase.class);
        assertTrue(el.isJsonObject());
        JsonObject obj = el.getAsJsonObject();

        JsonArray strArr = obj.getAsJsonArray("strings");
        assertEquals(2, strArr.size());
        assertEquals(
            "alpha",
            strArr.get(0)
                .getAsString());
        assertEquals(
            "beta",
            strArr.get(1)
                .getAsString());

        JsonArray intArr = obj.getAsJsonArray("ints");
        assertEquals(2, intArr.size());
        assertEquals(
            42,
            intArr.get(0)
                .getAsInt());
        assertEquals(
            -7,
            intArr.get(1)
                .getAsInt());

        JsonArray dblArr = obj.getAsJsonArray("doubles");
        assertEquals(2, dblArr.size());
        assertEquals(
            1.5d,
            dblArr.get(0)
                .getAsDouble(),
            1e-9);
        assertEquals(
            2.25d,
            dblArr.get(1)
                .getAsDouble(),
            1e-9);
    }

    @Test
    public void serializesCompoundTagList() {
        NBTTagList list = new NBTTagList();
        NBTTagCompound item = new NBTTagCompound();
        item.setString("id", "gt.metaitem");
        item.setInteger("count", 3);
        list.appendTag(item);

        JsonElement el = GSON.toJsonTree(list, NBTBase.class);
        assertTrue(el.isJsonArray());
        JsonArray arr = el.getAsJsonArray();
        assertEquals(1, arr.size());
        JsonObject first = arr.get(0)
            .getAsJsonObject();
        assertEquals(
            "gt.metaitem",
            first.get("id")
                .getAsString());
        assertEquals(
            3,
            first.get("count")
                .getAsInt());
    }
}
