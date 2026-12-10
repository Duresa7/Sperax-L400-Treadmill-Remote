# L400 BLE remote for the Waveshare ESP32-S3-Touch-LCD-5B: the ESP-IDF prototype (issue #11).
# firmware/waveshare-remote (Arduino) stays the default build; this one exists to be measured against it.
#
#   idf.py build                       normal build, in build/
#   idf.py -B build-measure -DSDKCONFIG=build-measure/sdkconfig \
#          -DSDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.measure" build
#                                      the measurement build (docs/firmware-measurements.md)
cmake_minimum_required(VERSION 3.22)

# PROJECT_VER, which the app descriptor and the USB identity line carry, the same way firmware/version.py names the
# Arduino builds.
include(${CMAKE_CURRENT_LIST_DIR}/version.cmake)

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
# Only build the components main/ (and what it needs) asks for.
idf_build_set_property(MINIMAL_BUILD ON)
project(l400_remote_idf)
