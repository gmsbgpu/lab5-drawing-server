-module(draw_tile).
-behaviour(gen_server).

-export([start_link/1, set_pixel/6, subscribe/2, unsubscribe/2, snapshot/2]).
-export([init/1, handle_call/3, handle_cast/2, handle_info/2]).

-record(tile, {x, y, width, height, pixels, subscribers = #{}}).

start_link(Coord) ->
    gen_server:start_link(?MODULE, Coord, []).

set_pixel(Tile, X, Y, Color, Name, Id) ->
    gen_server:call(Tile, {pixel, X, Y, Color, Name, Id}, 1000).

subscribe(Tile, Pid) ->
    gen_server:call(Tile, {subscribe, Pid}).

unsubscribe(Tile, Pid) ->
    gen_server:cast(Tile, {unsubscribe, Pid}).

snapshot(Tile, Subscriber) ->
    gen_server:call(Tile, {snapshot, Subscriber}, 1000).

init({TX, TY} = Coord) ->
    {Width, Height, Size} = draw_app:canvas(),
    X = TX * Size,
    Y = TY * Size,
    Pixels = draw_store:initial(Coord),
    draw_registry:put_tile(Coord, self()),
    {ok, #tile{x = X, y = Y, width = min(Size, Width - X),
               height = min(Size, Height - Y), pixels = Pixels}}.

handle_call({subscribe, Pid}, _From, State) ->
    {reply, ok, add_subscriber(Pid, undefined, State)};
handle_call({snapshot, none}, _From, State) ->
    {reply, State#tile.pixels, State};
handle_call({snapshot, {Pid, Token}}, _From, State) ->
    {reply, State#tile.pixels, add_subscriber(Pid, Token, State)};
handle_call({pixel, X, Y, Color, Name, Id}, _From, State)
        when is_integer(X), X >= 0, X < State#tile.width,
             is_integer(Y), Y >= 0, Y < State#tile.height,
             is_integer(Color), Color >= 0, Color =< 15 ->
    Pixels = case Color of
        0 -> maps:remove({X, Y}, State#tile.pixels);
        _ -> (State#tile.pixels)#{{X, Y} => Color}
    end,
    Change = #{x => State#tile.x + X, y => State#tile.y + Y, color => Color, by => Name},
    Event = case Id of
        undefined -> Change;
        _ -> Change#{id => Id}
    end,
    Subscribers = maps:filter(
        fun(Pid, {Monitor, Token}) ->
            case process_info(Pid, message_queue_len) of
                {message_queue_len, N} when N < 128 ->
                    Pid ! {pixel, Token, Event},
                    true;
                _ ->
                    Pid ! overloaded,
                    erlang:demonitor(Monitor, [flush]),
                    false
            end
        end, State#tile.subscribers),
    {reply, ok, State#tile{pixels = Pixels, subscribers = Subscribers}};
handle_call({pixel, _, _, _, _, _}, _From, State) ->
    {reply, invalid_pixel, State}.

handle_cast({unsubscribe, Pid}, State) ->
    case maps:take(Pid, State#tile.subscribers) of
        {{Ref, _}, Rest} ->
            erlang:demonitor(Ref, [flush]),
            {noreply, State#tile{subscribers = Rest}};
        error ->
            {noreply, State}
    end.

handle_info({'DOWN', _Ref, process, Pid, _}, State) ->
    {noreply, State#tile{subscribers = maps:remove(Pid, State#tile.subscribers)}}.

add_subscriber(Pid, Token, State) ->
    Subscribers = State#tile.subscribers,
    Ref = case maps:find(Pid, Subscribers) of
        {ok, {Existing, _}} -> Existing;
        error -> erlang:monitor(process, Pid)
    end,
    State#tile{subscribers = Subscribers#{Pid => {Ref, Token}}}.
