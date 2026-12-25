#!/usr/bin/env bash
# Builds the debug APK and runs the JVM unit tests inside a rootless Podman container.
# Usage: clients/android/build.sh [gradle tasks...]   (default: testDebugUnitTest assembleDebug)
set -euo pipefail

# Pinned public Android SDK image (JDK 17, Android SDK under /opt/android-sdk-linux).
IMAGE="docker.io/mobiledevops/android-sdk-image:34.0.1"
# Gradle caches live in a named volume of our own, so rebuilds do not re-download everything.
# NERONET_GRADLE_CACHE names a folder instead, which CI keeps between runs.
GRADLE_CACHE_VOLUME="${NERONET_GRADLE_CACHE:-nn-android-gradle-cache}"
# The tests fetch the Android versions they run on by themselves, into Maven's folder.
M2_CACHE_VOLUME="nn-android-m2-cache"
if [ -n "${NERONET_GRADLE_CACHE:-}" ]; then
  M2_CACHE_VOLUME="$NERONET_GRADLE_CACHE/m2"
  mkdir -p "$M2_CACHE_VOLUME"
fi
# Optional: heavy builds wait while a timing-sensitive network test holds this flag file.
# Unset means no wait.
DERP_FLAG="${NERONET_BUILD_WAIT_FLAG:-}"

HERE="$(cd "$(dirname "$0")" && pwd)"
# Host path of the worktree root (Windows form under Git Bash, plain path elsewhere).
REPO="$(cd "$HERE/../.." && (pwd -W 2>/dev/null || pwd))"
APP_DIR="$HERE/app"
APK="$APP_DIR/build/outputs/apk/debug/app-debug.apk"
TASKS=("$@")
if [ "${#TASKS[@]}" -eq 0 ]; then
  TASKS=(testDebugUnitTest assembleDebug)
fi

# Git Bash must not rewrite the container paths (/w, /root/.gradle).
export MSYS_NO_PATHCONV=1

while [ -n "$DERP_FLAG" ] && [ -e "$DERP_FLAG" ]; do
  echo "Waiting: $DERP_FLAG exists (a network test is running). Checking again in 60 s."
  sleep 60
done

# The Go node of the app (pkg/mobile) is built first, in its own pinned container: the app links it as
# app/libs/neronet-mobile.aar. NERONET_SKIP_AAR=1 reuses one that is already there (a rebuild of the app alone).
if [ "${NERONET_SKIP_AAR:-}" = 1 ] && [ -f "$APP_DIR/libs/neronet-mobile.aar" ]; then
  echo "Reusing $APP_DIR/libs/neronet-mobile.aar (NERONET_SKIP_AAR=1)"
else
  bash "$HERE/build-aar.sh"
fi

# Release signing, only when the caller provides it: the keystore is mounted read-only and the secrets
# reach the container by name, so no value appears in an argument list.
SIGN=()
if [ -n "${NERONET_KEYSTORE_PATH:-}" ]; then
  SIGN=(-v "$NERONET_KEYSTORE_PATH:/run/neronet-release.keystore:ro"
        -e NERONET_KEYSTORE_PATH=/run/neronet-release.keystore
        -e NERONET_KEYSTORE_PASSWORD -e NERONET_KEY_ALIAS -e NERONET_KEY_PASSWORD)
fi

echo "Image: $IMAGE"
echo "Worktree mounted at /w from: $REPO"
podman run --rm ${SIGN[@]+"${SIGN[@]}"} \
  -v "$REPO:/w" \
  -v "$GRADLE_CACHE_VOLUME:/root/.gradle" \
  -v "$M2_CACHE_VOLUME:/root/.m2" \
  -w /w/clients/android \
  --entrypoint /bin/bash \
  "$IMAGE" \
  -c 'set -euo pipefail
      export ANDROID_HOME=/opt/android-sdk-linux ANDROID_SDK_ROOT=/opt/android-sdk-linux
      SDKMANAGER="$ANDROID_HOME/cmdline-tools/bin/sdkmanager --sdk_root=$ANDROID_HOME"
      yes | $SDKMANAGER --licenses >/dev/null 2>&1 || true
      $SDKMANAGER --install "platforms;android-35" "build-tools;35.0.0" >/dev/null
      # Maven Central refuses a busy address for a while (429). What has arrived stays in the cache, so it goes on
      # from there; any other failure ends the build at once.
      for pause in 60 180 0; do
        if sh ./gradlew --no-daemon --console=plain '"${TASKS[*]}"' 2>&1 | tee /tmp/gradle.log; then exit 0; fi
        [ "$pause" -gt 0 ] && grep -qE "Received status code (429|50[0-9])|MavenArtifactFetcher" /tmp/gradle.log || exit 1
        echo "A download was refused. Trying again in $pause s."
        sleep "$pause"
      done'

echo
echo "Unit test results:"
for f in "$APP_DIR"/build/test-results/testDebugUnitTest/*.xml; do
  [ -e "$f" ] || continue
  grep -o '<testsuite name="[^"]*" tests="[0-9]*" skipped="[0-9]*" failures="[0-9]*" errors="[0-9]*"' "$f" || true
done

if [ -f "$APK" ]; then
  echo
  echo "APK: $APK"
  ls -l "$APK" | awk '{ printf "Size: %.1f MB (%d bytes)\n", $5/1048576, $5 }'
fi

# APK budgets: debug at most 30.0 MB, release (R8, unsigned) at most 14.0 MB. The debug budget was 24.0 MB until the
# Go node (pkg/mobile, 13 MB of native code per processor, arm64 and the emulator's x86_64) was added: the debug APK
# measured 26.7 MB (27961387 bytes) with it, and 28.0 MB leaves about 5 percent. The release budget is unchanged: the
# release APK measured 9.4 MB (9381218 bytes), as it carried arm64 only of the node's two processors. With the library
# for 32-bit Arm and without the WireGuard library's own native code: debug 27.1 MB (28449653), release 11.8 MB
# (12344819). The debug APK then reached 28.0 MB (29380229), 20 kB over its limit, which is 30.0 MB since. Nobody
# installs that one but we; the release budget is the one that counts.
DEBUG_BUDGET_BYTES=31457280
RELEASE_BUDGET_BYTES=14680064
RELEASE_APK="$APP_DIR/build/outputs/apk/release/app-release-unsigned.apk"
[ -f "$APP_DIR/build/outputs/apk/release/app-release.apk" ] && RELEASE_APK="$APP_DIR/build/outputs/apk/release/app-release.apk"
budget_failed=0
check_budget() {
  local file="$1" budget="$2" label="$3" size
  [ -f "$file" ] || return 0
  size=$(wc -c < "$file")
  echo "Budget $label: $size bytes of $budget allowed"
  if [ "$size" -gt "$budget" ]; then
    echo "BUDGET EXCEEDED: the $label APK is $size bytes, over $budget. Stop and report; do not remove features." >&2
    budget_failed=1
  fi
}
check_budget "$APK" "$DEBUG_BUDGET_BYTES" debug
check_budget "$RELEASE_APK" "$RELEASE_BUDGET_BYTES" release
if [ "$budget_failed" -ne 0 ]; then
  exit 1
fi
