#pragma once

#include <cstdint>

#include "cc/browsish/bvs_writer.h"

class SkTypeface;

namespace browsish {

// Sends `typeface` over `client` unless it was sent before. Returns the ID it goes by, 0 if the
// typeface has no data to send.
uint64_t EnsureFontSent(BvsClient& client, SkTypeface* typeface);

}  // namespace browsish
