-module(draw_store).
-behaviour(gen_server).

-export([start_link/0, initial/1, save/0, read_tiles/1]).
-export([init/1, handle_call/3, handle_cast/2, handle_info/2]).

start_link() ->
    gen_server:start_link({local, ?MODULE}, ?MODULE, [], []).

initial(Coord) ->
    gen_server:call(?MODULE, {initial, Coord}).

save() ->
    gen_server:call(?MODULE, save, infinity).

%% Executed by the caller. Joining clients do not queue behind disk writes.
read_tiles(Subscriber) ->
    try
        {ok, [begin
                  Pid = draw_registry:tile(Coord),
                  {Coord, Pid, draw_tile:snapshot(Pid, Subscriber)}
              end || Coord <- draw_tile_sup:coords()]}
    catch
        exit:_ -> {error, tile_unavailable};
        error:badarg -> {error, tile_unavailable}
    end.

init([]) ->
    Path = filename:join(application:get_env(draw, data_dir, "data"), "canvas.term"),
    schedule_save(),
    {ok, {Path, load(Path)}}.

handle_call({initial, Coord}, _From, {_, Saved} = State) ->
    {reply, maps:get(Coord, Saved, #{}), State};
handle_call(save, _From, State) ->
    {Result, Next} = save_canvas(State),
    {reply, Result, Next}.

handle_cast(_, State) ->
    {noreply, State}.

handle_info(save, State) ->
    {_, Next} = save_canvas(State),
    schedule_save(),
    {noreply, Next}.

schedule_save() ->
    Delay = application:get_env(draw, snapshot_interval_ms, 5000),
    erlang:send_after(Delay, self(), save).

load(Path) ->
    Geometry = draw_app:canvas(),
    case file:read_file(Path) of
        {ok, Bin} ->
            try binary_to_term(Bin, [safe]) of
                {Geometry, Tiles} when is_map(Tiles) -> Tiles;
                _ -> #{}
            catch
                error:badarg -> #{}
            end;
        {error, enoent} -> #{};
        {error, Reason} ->
            logger:warning("Cannot read canvas: ~p", [Reason]),
            #{}
    end.

save_canvas({Path, _} = State) ->
    case read_tiles(none) of
        {ok, Tiles} ->
            Saved = maps:from_list([{Coord, Pixels} || {Coord, _, Pixels} <- Tiles]),
            case write(Path, term_to_binary({draw_app:canvas(), Saved})) of
                ok -> {ok, {Path, Saved}};
                {error, Reason} = Error ->
                    logger:warning("Cannot save canvas: ~p", [Reason]),
                    {Error, State}
            end;
        Error ->
            {Error, State}
    end.

write(Path, Data) ->
    Temp = Path ++ ".tmp",
    case filelib:ensure_dir(Path) of
        ok ->
            case file:write_file(Temp, Data, [sync]) of
                ok -> file:rename(Temp, Path);
                Error -> Error
            end;
        Error -> Error
    end.
