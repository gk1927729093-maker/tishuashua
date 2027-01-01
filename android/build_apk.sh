#!/usr/bin/env bash
# 一键构建「题刷刷」Android APK（arm64-v8a，Android 7.0+）
#
# 依赖（路径都可用环境变量覆盖）：
#   JAVA_HOME         JDK 17（javac / keytool；d8、apksigner 也用它）
#   ANDROID_HOME      含 build-tools/34.0.0 与 platforms/android-34/android.jar
#   ANDROID_NDK_HOME  NDK r26d（含 toolchains/llvm/prebuilt/linux-x86_64，用来交叉编译 Rust）
#   TSS_KEYSTORE      本机 keystore 路径，口令通过 TSS_SIGN_PASS 环境变量传入
#   SKIP_RUST=1       跳过 Rust 交叉编译，直接复用 $CARGO_TARGET_DIR/aarch64-linux-android/release/tishuashua
#
# 产物：dist/题刷刷-v3.6.0.apk（自签名，仅用于自己安装测试）
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MVP="$(cd "$HERE/.." && pwd)"
VERSION_NAME="3.6.0"
VERSION_CODE="27"
KS="${TSS_KEYSTORE:-$HERE/tishuashua.keystore}"
: "${TSS_SIGN_PASS:?请通过环境变量设置本地签名口令 TSS_SIGN_PASS}"
if [ ! -f "$KS" ]; then
  echo "未找到本地签名文件，请设置 TSS_KEYSTORE。" >&2
  exit 1
fi
OUT_DIR="$MVP/dist"
OUT_APK="$OUT_DIR/题刷刷-v${VERSION_NAME}.apk"

: "${JAVA_HOME:?请设置 JAVA_HOME 为 JDK 17 目录}"
: "${ANDROID_HOME:?请设置 ANDROID_HOME（含 build-tools/34.0.0 与 platforms/android-34）}"
BT="$ANDROID_HOME/build-tools/34.0.0"
ANDROID_JAR="$ANDROID_HOME/platforms/android-34/android.jar"
export PATH="$JAVA_HOME/bin:$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/ts-target}"

# 中间产物放在系统临时目录（可用 BUILD_DIR 覆盖）；只有最终 APK 写回 mvp/dist/
BUILD_PARENT="${BUILD_DIR:-${TMPDIR:-/tmp}}"
mkdir -p "$BUILD_PARENT"
BUILD="$(mktemp -d "$BUILD_PARENT/tishuashua-apk.XXXXXXXX")"
trap 'rm -rf -- "$BUILD"' EXIT
mkdir -p "$BUILD/gen" "$BUILD/classes" "$BUILD/dex" "$BUILD/lib/arm64-v8a" "$OUT_DIR"

# ---------- 1. Rust 后端交叉编译为 aarch64-linux-android（PIE 可执行文件） ----------
SO="$BUILD/lib/arm64-v8a/libtishuashua.so"
if [ "${SKIP_RUST:-0}" = "1" ]; then
  cp "$CARGO_TARGET_DIR/aarch64-linux-android/release/tishuashua" "$SO"
else
  : "${ANDROID_NDK_HOME:?请设置 ANDROID_NDK_HOME（NDK r26d）}"
  TC="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin"
  export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$TC/aarch64-linux-android24-clang"
  export CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS="-C link-arg=-Wl,-z,max-page-size=16384"
  export CC_aarch64_linux_android="$TC/aarch64-linux-android24-clang"
  export AR_aarch64_linux_android="$TC/llvm-ar"
  export RANLIB_aarch64_linux_android="$TC/llvm-ranlib"
  (cd "$MVP" && cargo build --locked --release --target aarch64-linux-android)
  cp "$CARGO_TARGET_DIR/aarch64-linux-android/release/tishuashua" "$SO"
fi
chmod +x "$SO"

# ---------- 2. 编译资源与清单 → base.apk + R.java ----------
"$BT/aapt2" compile --dir "$HERE/res" -o "$BUILD/res.zip"
"$BT/aapt2" link \
  -o "$BUILD/base.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$HERE/AndroidManifest.xml" \
  -R "$BUILD/res.zip" \
  --java "$BUILD/gen" \
  --auto-add-overlay \
  --min-sdk-version 24 \
  --target-sdk-version 34 \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION_NAME"

# ---------- 3. 编译 Java → class → dex ----------
find "$BUILD/gen" "$HERE/src" -name '*.java' > "$BUILD/sources.txt"
# 不用 -bootclasspath：android.jar 里没有 java.lang.invoke.LambdaMetafactory，lambda 会编译不过；
# 放到 -classpath 上即可（java.* 用 JDK 的，android.* 用 android.jar，d8 负责脱糖）
javac --release 8 -parameters -Xlint:-options -encoding UTF-8 \
  -classpath "$ANDROID_JAR" -d "$BUILD/classes" @"$BUILD/sources.txt"
find "$BUILD/classes" -name '*.class' > "$BUILD/classes.txt"
"$BT/d8" --release --lib "$ANDROID_JAR" --min-api 24 --output "$BUILD/dex" @"$BUILD/classes.txt"

# ---------- 4. 把 classes.dex 与 lib/arm64-v8a/libtishuashua.so 塞进 APK ----------
python3 - "$BUILD/base.apk" "$BUILD/unsigned.apk" "$BUILD/dex/classes.dex" "$SO" <<'PY'
import sys, zipfile
base, out, dex, so = sys.argv[1:5]
with zipfile.ZipFile(base) as zin, zipfile.ZipFile(out, "w") as zout:
    for item in zin.infolist():
        zi = zipfile.ZipInfo(item.filename, date_time=item.date_time)
        zi.compress_type = item.compress_type
        zi.external_attr = item.external_attr
        zout.writestr(zi, zin.read(item.filename))
    zout.write(dex, "classes.dex", compress_type=zipfile.ZIP_DEFLATED)
    zout.write(so, "lib/arm64-v8a/libtishuashua.so", compress_type=zipfile.ZIP_DEFLATED)
print("packaged:", out)
PY

# ---------- 5. 对齐 + 签名（使用本地提供的签名文件） ----------
"$BT/zipalign" -f -p 4 "$BUILD/unsigned.apk" "$BUILD/aligned.apk"
# 先签到临时目录，再覆盖拷贝到 dist/（部分挂载盘/文件系统不支持直接替换已存在的文件）
"$BT/apksigner" sign --ks "$KS" --ks-pass env:TSS_SIGN_PASS --key-pass env:TSS_SIGN_PASS \
  --v1-signing-enabled true --v2-signing-enabled true \
  --out "$BUILD/signed.apk" "$BUILD/aligned.apk"
"$BT/apksigner" verify --print-certs "$BUILD/signed.apk" | head -5
cp -f "$BUILD/signed.apk" "$OUT_APK"
ls -lh "$OUT_APK"
echo "APK 已生成：$OUT_APK"
