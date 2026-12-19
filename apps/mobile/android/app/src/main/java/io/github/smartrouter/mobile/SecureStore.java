package io.github.smartrouter.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** 用 Android Keystore 里的 AES 密钥（不可导出）加密保存 Key，密文放在应用私有的 SharedPreferences。 */
final class SecureStore {
  private static final String ALIAS = "smartrouter.secure";
  private final SharedPreferences prefs;

  SecureStore(Context context) {
    prefs = context.getSharedPreferences("secure", Context.MODE_PRIVATE);
  }

  private SecretKey key() throws Exception {
    KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
    ks.load(null);
    if (ks.containsAlias(ALIAS)) return ((KeyStore.SecretKeyEntry) ks.getEntry(ALIAS, null)).getSecretKey();
    KeyGenerator gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
    gen.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build());
    return gen.generateKey();
  }

  synchronized void put(String name, String value) throws Exception {
    Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
    cipher.init(Cipher.ENCRYPT_MODE, key());
    byte[] iv = cipher.getIV();
    byte[] data = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
    byte[] out = new byte[1 + iv.length + data.length];
    out[0] = (byte) iv.length;
    System.arraycopy(iv, 0, out, 1, iv.length);
    System.arraycopy(data, 0, out, 1 + iv.length, data.length);
    prefs.edit().putString(name, Base64.encodeToString(out, Base64.NO_WRAP)).commit();
  }

  synchronized String get(String name) throws Exception {
    String stored = prefs.getString(name, null);
    if (stored == null) return null;
    byte[] raw = Base64.decode(stored, Base64.NO_WRAP);
    int ivLen = raw[0];
    Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
    cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, raw, 1, ivLen));
    byte[] plain = cipher.doFinal(raw, 1 + ivLen, raw.length - 1 - ivLen);
    return new String(plain, StandardCharsets.UTF_8);
  }

  synchronized void remove(String name) {
    prefs.edit().remove(name).commit();
  }
}
