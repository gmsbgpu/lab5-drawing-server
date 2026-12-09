-module(draw_app).
-behaviour(application).

-export([start/2, prep_stop/1, stop/1, canvas/0]).

start(_Type, _Args) ->
    draw_sup:start_link().

prep_stop(State) ->
    supervisor:terminate_child(draw_sup, draw_web),
    draw_conn_sup:stop_connections(),
    draw_store:save(),
    State.

stop(_State) ->
    ok.

canvas() ->
    {application:get_env(draw, width, 128),
     application:get_env(draw, height, 128),
     application:get_env(draw, tile_size, 16)}.
