-module(draw_registry).
-behaviour(gen_server).

-export([start_link/0, put_tile/2, tile/1, add_player/2]).
-export([init/1, handle_continue/2, handle_call/3, handle_cast/2, handle_info/2]).

start_link() ->
    gen_server:start_link({local, ?MODULE}, ?MODULE, [], []).

put_tile(Coord, Pid) ->
    ets:insert(?MODULE, {{tile, Coord}, Pid}).

tile(Coord) ->
    ets:lookup_element(?MODULE, {tile, Coord}, 2, undefined).

add_player(Id, Name) ->
    gen_server:call(?MODULE, {add_player, Id, Name}).

init([]) ->
    ets:new(?MODULE, [named_table, public, {read_concurrency, true}]),
    {ok, #{}, {continue, find_tiles}}.

handle_continue(find_tiles, Players) ->
    case whereis(draw_tile_sup) of
        undefined -> ok;
        Sup ->
            Ordered = supervisor:which_children(Sup),
            [ets:insert_new(?MODULE, {{tile, Coord}, Pid})
             || {Coord, Pid, worker, _} <- Ordered, is_pid(Pid)]
    end,
    {noreply, Players}.

handle_call({add_player, Id, Name}, {Pid, _}, Players) ->
    Ref = erlang:monitor(process, Pid),
    ets:insert(?MODULE, {{player, Id}, {Pid, Name}}),
    {reply, ok, Players#{Ref => Id}}.

handle_cast(_, Players) ->
    {noreply, Players}.

handle_info({'DOWN', Ref, process, _, _}, Players) ->
    {Id, Rest} = maps:take(Ref, Players),
    ets:delete(?MODULE, {player, Id}),
    {noreply, Rest}.
