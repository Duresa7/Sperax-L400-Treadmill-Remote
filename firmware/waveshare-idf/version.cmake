# Sets PROJECT_VER the way firmware/version.py names the Arduino builds, so the identity line
# "L400-REMOTE <version> <board>" reads the same from both:
#   v* tag build in CI -> the tag without its "v" (e.g. 0.2.0)
#   otherwise          -> `git describe --tags --always --dirty` without the "v"
#   no git             -> "dev"
# Only [A-Za-z0-9._+-] is kept, at most 31 characters, so the value is one token that is safe in JSON and on a line.
if("$ENV{GITHUB_REF_TYPE}" STREQUAL "tag" AND NOT "$ENV{GITHUB_REF_NAME}" STREQUAL "")
    set(l400_version "$ENV{GITHUB_REF_NAME}")
else()
    execute_process(COMMAND git describe --tags --always --dirty
                    WORKING_DIRECTORY "${CMAKE_CURRENT_LIST_DIR}"
                    OUTPUT_VARIABLE l400_version
                    RESULT_VARIABLE l400_git_result
                    OUTPUT_STRIP_TRAILING_WHITESPACE
                    ERROR_QUIET
                    TIMEOUT 10)
    if(NOT l400_git_result EQUAL 0)
        set(l400_version "")
    endif()
endif()
string(REGEX REPLACE "^v" "" l400_version "${l400_version}")
string(REGEX REPLACE "[^A-Za-z0-9._+-]" "" l400_version "${l400_version}")
string(SUBSTRING "${l400_version}" 0 31 l400_version)
if(l400_version STREQUAL "")
    set(l400_version "dev")
endif()
set(PROJECT_VER "${l400_version}")
message(STATUS "L400 firmware version: ${PROJECT_VER}")
