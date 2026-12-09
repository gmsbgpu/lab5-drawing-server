-module(draw_tile_sup).
-behaviour(supervisor).

-export([start_link/0, init/1, coords/0]).

start_link() ->
    supervisor:start_link({local, ?MODULE}, ?MODULE, []).

init([]) ->
    Children = [#{id => Coord, start => {draw_tile, start_link, [Coord]}}
                || Coord <- coords()],
    {ok, {#{strategy => one_for_one}, Children}}.

coords() ->
    {Width, Height, Size} = draw_app:canvas(),
    [{TX, TY} || TY <- lists:seq(0, (Height - 1) div Size),
                 TX <- lists:seq(0, (Width - 1) div Size)].
