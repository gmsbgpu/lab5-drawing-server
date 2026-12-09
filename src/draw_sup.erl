-module(draw_sup).
-behaviour(supervisor).

-export([start_link/0, init/1]).

start_link() ->
    supervisor:start_link({local, ?MODULE}, ?MODULE, []).

init([]) ->
    Children = [
        #{id => draw_registry, start => {draw_registry, start_link, []}},
        #{id => draw_store, start => {draw_store, start_link, []}},
        #{id => draw_tile_sup, start => {draw_tile_sup, start_link, []}, type => supervisor},
        #{id => draw_conn_sup, start => {draw_conn_sup, start_link, []}, type => supervisor},
        draw_web:child_spec()
    ],
    {ok, {#{strategy => one_for_one}, Children}}.
