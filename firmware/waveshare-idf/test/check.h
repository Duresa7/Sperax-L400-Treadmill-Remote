/* A few asserts for the host tests: each failure prints where it happened, and the process exits non-zero at the end
 * when any failed. */
#pragma once

#include <stdio.h>
#include <string.h>

static int check_failures;
static int check_count;

#define CHECK(cond)                                                                   \
    do {                                                                              \
        check_count++;                                                                \
        if (!(cond)) {                                                                \
            check_failures++;                                                         \
            fprintf(stderr, "%s:%d: CHECK failed: %s\n", __FILE__, __LINE__, #cond); \
        }                                                                             \
    } while (0)

#define CHECK_EQ(a, b)                                                                                      \
    do {                                                                                                    \
        check_count++;                                                                                      \
        const long long a_ = (long long)(a), b_ = (long long)(b);                                           \
        if (a_ != b_) {                                                                                     \
            check_failures++;                                                                               \
            fprintf(stderr, "%s:%d: CHECK_EQ failed: %s == %s (%lld != %lld)\n", __FILE__, __LINE__, #a, #b, \
                    a_, b_);                                                                                \
        }                                                                                                   \
    } while (0)

#define RUN(test)                    \
    do {                             \
        printf("-- %s\n", #test);   \
        test();                      \
    } while (0)

static int check_report(const char *suite)
{
    printf("%s: %d checks, %d failed\n", suite, check_count, check_failures);
    return check_failures == 0 ? 0 : 1;
}
