set(srcs "main.c" "remote.c" "serial_link.c" "central.c" "ui.c")
if(CONFIG_L400_MEASURE)
    list(APPEND srcs "measure.c")
endif()

# Requirements are read before the configuration is, so measure.c's (app_update, bootloader_support) are always
# listed. Without the measurement mode nothing links from them.
idf_component_register(SRCS ${srcs}
                       INCLUDE_DIRS "."
                       PRIV_REQUIRES board display touch bt nvs_flash esp_timer esp_app_format app_update
                                     bootloader_support esp_driver_usb_serial_jtag lvgl__lvgl)
