set -eu
xcrun clang -O3 -target arm64-apple-macos15.0 -dynamiclib -Werror -fobjc-arc -framework CoreML -framework Foundation -install_name @rpath/CoreTracking.dylib -o CoreTracking.dylib CoreTracking.m
codesign --verify CoreTracking.dylib
