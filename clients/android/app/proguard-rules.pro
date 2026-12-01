# The Go node (pkg/mobile, made by clients/android/build-aar.sh). Its native code finds these Java classes and
# methods by name (JNI), so R8 must neither rename nor remove them. The classes are small: the library's size
# is its native code.
-keep class go.** { *; }
-keep class com.darknero.neronet.mobile.** { *; }
