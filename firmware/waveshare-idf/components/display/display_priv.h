/* Adapted from OpenTouchDeck (github.com/Duresa7/OpenTouchDeck), firmware/components/display/display_priv.h at
 * commit 082fa040. Licensed under the Apache License 2.0: see firmware/waveshare-idf/LICENSE-OpenTouchDeck.
 * Changed: only panel_rgb_create is kept; the perf, snapshot and copy-debt declarations are removed. */

#pragma once

#include <stddef.h>
#include "esp_err.h"
#include "esp_lcd_types.h"

esp_err_t panel_rgb_create(size_t num_fbs, esp_lcd_panel_handle_t *out);
