package com.lightning.mod.client.export;

import java.lang.reflect.Field;
import java.util.List;

import net.minecraft.nbt.*;

import com.google.gson.*;

public class NbtTagSerializer implements JsonSerializer<NBTBase> {

    /** {@code NBTTagList.tagList}（SRG {@code field_74747_a}）静态缓存句柄，兼容混淆生产环境。 */
    private static final Field TAG_LIST_FIELD = resolveTagListField();

    private static Field resolveTagListField() {
        for (String name : new String[] { "field_74747_a", "tagList" }) {
            try {
                Field f = NBTTagList.class.getDeclaredField(name);
                f.setAccessible(true);
                return f;
            } catch (Throwable ignored) {
                // 尝试下一个候选名
            }
        }
        return null;
    }

    private static List<?> readTagList(NBTTagList list) {
        if (TAG_LIST_FIELD == null) {
            return null;
        }
        try {
            Object v = TAG_LIST_FIELD.get(list);
            return v instanceof List ? (List<?>) v : null;
        } catch (Throwable ignored) {
            return null;
        }
    }

    @Override
    public JsonElement serialize(NBTBase src, java.lang.reflect.Type typeOfSrc, JsonSerializationContext context) {
        if (src == null) return JsonNull.INSTANCE;

        switch (src.getId()) {
            case 0:
                return JsonNull.INSTANCE; // TAG_End
            case 1:
                return new JsonPrimitive(((NBTTagByte) src).func_150290_f()); // TAG_Byte
            case 2:
                return new JsonPrimitive(((NBTTagShort) src).func_150289_e()); // TAG_Short
            case 3:
                return new JsonPrimitive(((NBTTagInt) src).func_150287_d()); // TAG_Int
            case 4:
                return new JsonPrimitive(((NBTTagLong) src).func_150291_c()); // TAG_Long
            case 5:
                return new JsonPrimitive(((NBTTagFloat) src).func_150288_h()); // TAG_Float
            case 6:
                return new JsonPrimitive(((NBTTagDouble) src).func_150286_g()); // TAG_Double
            case 7: { // TAG_Byte_Array
                JsonArray arr = new JsonArray();
                for (byte b : ((NBTTagByteArray) src).func_150292_c()) arr.add(new JsonPrimitive(b));
                return arr;
            }
            case 8:
                return new JsonPrimitive(((NBTTagString) src).func_150285_a_()); // TAG_String
            case 9: { // TAG_List
                JsonArray arr = new JsonArray();
                NBTTagList list = (NBTTagList) src;
                List<?> tags = readTagList(list);
                if (tags != null) {
                    for (int i = 0; i < tags.size(); i++) {
                        Object elem = tags.get(i);
                        arr.add(context.serialize(elem instanceof NBTBase ? (NBTBase) elem : null));
                    }
                } else {
                    for (int i = 0; i < list.tagCount(); i++) {
                        arr.add(context.serialize(list.getCompoundTagAt(i)));
                    }
                }
                return arr;
            }
            case 10: { // TAG_Compound
                JsonObject obj = new JsonObject();
                NBTTagCompound cmp = (NBTTagCompound) src;
                for (Object keyObj : cmp.func_150296_c()) {
                    String key = (String) keyObj;
                    obj.add(key, context.serialize(cmp.getTag(key)));
                }
                return obj;
            }
            case 11: { // TAG_Int_Array
                JsonArray arr = new JsonArray();
                for (int i : ((NBTTagIntArray) src).func_150302_c()) arr.add(new JsonPrimitive(i));
                return arr;
            }
            default:
                return JsonNull.INSTANCE;
        }
    }
}
