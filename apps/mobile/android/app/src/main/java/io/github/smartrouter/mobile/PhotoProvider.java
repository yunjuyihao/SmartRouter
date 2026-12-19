package io.github.smartrouter.mobile;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;

/**
 * 拍照用的临时文件：系统相机把照片写到这里（应用缓存目录 photos/），网页再读出来上传。
 * 只对被临时授权的相机应用开放（exported=false + grantUriPermissions），不需要相机或存储权限。
 */
public class PhotoProvider extends ContentProvider {
  static final String AUTHORITY = "io.github.smartrouter.mobile.photos";

  static File dir(android.content.Context context) {
    File d = new File(context.getCacheDir(), "photos");
    if (!d.exists()) d.mkdirs();
    return d;
  }

  static Uri uriFor(String name) {
    return Uri.parse("content://" + AUTHORITY + "/" + name);
  }

  private File fileOf(Uri uri) throws FileNotFoundException {
    String name = uri.getLastPathSegment();
    if (name == null || !name.matches("[\\w.-]+\\.jpg")) throw new FileNotFoundException("无效的照片");
    return new File(dir(getContext()), name);
  }

  @Override public boolean onCreate() {
    return true;
  }

  @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
    return ParcelFileDescriptor.open(fileOf(uri), ParcelFileDescriptor.parseMode(mode));
  }

  @Override public String getType(Uri uri) {
    return "image/jpeg";
  }

  @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String sort) {
    try {
      File f = fileOf(uri);
      MatrixCursor c = new MatrixCursor(new String[] { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE });
      c.addRow(new Object[] { f.getName(), f.length() });
      return c;
    } catch (FileNotFoundException e) {
      return null;
    }
  }

  @Override public Uri insert(Uri uri, ContentValues values) {
    return null;
  }

  @Override public int delete(Uri uri, String selection, String[] args) {
    try {
      return fileOf(uri).delete() ? 1 : 0;
    } catch (FileNotFoundException e) {
      return 0;
    }
  }

  @Override public int update(Uri uri, ContentValues values, String selection, String[] args) {
    return 0;
  }
}
