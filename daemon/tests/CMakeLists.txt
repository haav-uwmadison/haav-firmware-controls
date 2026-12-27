# Daemon tests (run with `ctest --test-dir build --output-on-failure`). They build the same sources as the daemon
# against the same MAVLink/ixwebsocket/json, and never open a serial port or an SDL controller: the core is driven
# through its injected I/O and the simulated Pixhawk (platform/sim_vehicle.cpp).

add_library(mission_core STATIC
  ${CMAKE_SOURCE_DIR}/src/core/boat_control.cpp
  ${CMAKE_SOURCE_DIR}/src/core/mission.cpp
  ${CMAKE_SOURCE_DIR}/src/platform/sim_vehicle.cpp
  ${CMAKE_SOURCE_DIR}/src/platform/ws_server.cpp)
target_include_directories(mission_core PUBLIC ${CMAKE_SOURCE_DIR}/src ${mavlink_SOURCE_DIR} ${CMAKE_CURRENT_SOURCE_DIR})
target_compile_definitions(mission_core PUBLIC MAVLINK_NO_CONVERSION_HELPERS)
target_link_libraries(mission_core PUBLIC nlohmann_json::nlohmann_json ixwebsocket::ixwebsocket)
if(MSVC)
  target_compile_options(mission_core PUBLIC /W3 /utf-8)
  target_compile_definitions(mission_core PUBLIC _CRT_SECURE_NO_WARNINGS NOMINMAX WIN32_LEAN_AND_MEAN)
  target_link_libraries(mission_core PUBLIC ws2_32)
else()
  target_compile_options(mission_core PUBLIC -Wall -Wextra -Wno-address-of-packed-member -Wno-unused-parameter)
endif()

function(add_daemon_test name)
  add_executable(${name} ${name}.cpp)
  target_link_libraries(${name} PRIVATE mission_core)
  add_test(NAME ${name} COMMAND ${name})
endfunction()

add_daemon_test(boat_control_test)
add_daemon_test(mission_test)
add_daemon_test(ws_server_test)

# End to end: starts the real mission_daemon binary in --sim mode and talks to it over a WebSocket. Not on Windows
# (the test spawns the process with POSIX calls); the daemon build on Windows still runs the unit tests above.
if(NOT WIN32)
  add_executable(daemon_e2e_test daemon_e2e_test.cpp)
  target_link_libraries(daemon_e2e_test PRIVATE mission_core)
  add_dependencies(daemon_e2e_test mission_daemon)
  add_test(NAME daemon_e2e_test COMMAND daemon_e2e_test $<TARGET_FILE:mission_daemon>)
  # Opt-in (slow, about 30 s): the stalled-client probe from the engineering review, F1. It currently shows the
  # daemon freezing, so it is a known gap. Enable with -DHAAV_SLOW_TESTS=ON, run with: ctest -L slow
  option(HAAV_SLOW_TESTS "Also register the slow stalled-WebSocket-client probe" OFF)
  if(HAAV_SLOW_TESTS)
    add_test(NAME daemon_stalled_client_test COMMAND daemon_e2e_test $<TARGET_FILE:mission_daemon> stalled)
    set_tests_properties(daemon_stalled_client_test PROPERTIES LABELS slow TIMEOUT 120)
  endif()
endif()
