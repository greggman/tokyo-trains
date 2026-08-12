# Development Notes

This is another AI generated program.
Maybe you consider that AI Slop but I'm happy with the result.

You can look at the [PLAN.md](PLAN.md) which Claude wrote based on
this prompt:

> In this folder I want to make a 3d tokyo subway station viewer. The view
> should be an x-ray view from outside the station. We'll use WebGL/WebGPU for
> rendering, no libraries. Eventually I'd like to do multiple stations, and all
> connecting pedstrian tunnels/passages which means we'll need a way to stream
> and manage assets but for now we can start with Shinjuku station. It would be
> nice to show trains and subways comming in and out based currently pubished
> scheduled and the current time and let the user set the time. That basically
> means every train's position can be derived from its track and the
> time.
>
> Can you make a plan in the current folder for this? We'll need to
> find data which I believe is available from the Japanese government

Here's some progress shots. Claude went off and researched data sources.
It downloaded what it could and in less than 2 hours we had this which shows
the Toei tracks, since those are the only tracks it could find public
schedules for.

<img src="screenshots/progress-001-01h45m.png">

Another 30 minutes and it had the Shinjuku Station complex.
I needed to point out what "complex" means, or rather what I wanted.
I wanted every underground passage that connects to Shinjuku station.
That includes Seibu-Shinjuku which connected via an underground shopping
mall, "Subnade". It also includes Shinjuku 3-Chome as that is connected
by tunnels as well. Depending on your point of view, all of these are
separate stations

* JR Shinjuku
* Seibu Shinjuku
* Odakyu Shinjuku
* Keio Shinjuku
* Toei Shinjuku Nishiguchi
* Toei Shinjuku 3-Chome
* Tokyo Subway Shinjuku 3-Chome
* Tokyo Subway Shinjuki

6 different companies run their respective stations. But they all
connect through tunnels.

Following the rule above that they must connect via pedestrian
passages underground or at least indoors, Tochomae station,
and Nishi Shinjuku Station are not part of the complex as there
is no actual passage. You have to exit to the surface, walk 20-50
meters, then go back underground.

Similarly, Yoyogi station and Minami-Shinjuku station are not
part of the complex even though they almost seem to touch it.

<img src="screenshots/progress-002-00h30m.png">

Another 30 minutes we had all the tracks in with synthetic
schedules.

<img src="screenshots/progress-003-00h30m.png">

Another 25 minutes and we had train carriages when you zoom in.
This is also mostly synthetic. I happened to know Marunouchi line
only fits 6 car trains but other tracks have much longer platforms.

<img src="screenshots/progress-005-00h25m.png">

Another 15 minutes and the trains had depth so they'd pass under/over
each other in Shinjuku

<img src="screenshots/progress-004-00h15m.png">

After that, progress slowed to dealing with small issues and nits.
For example there was at least 1 line that didn't exist, just a straight
like going north-north-west. There were lines that and way too many trains
running at the same time. There were things like the train carriages were
always vertical and so looked like a stair case when going down under
Shinjuku. They also oriented around the orientation of their center point
which made them snap around corners.

I suggested using wire frames for the station and got here

<img src="screenshots/progress-007.png">

It looked better but not great. I pointed out that there were lots of lines
that were road edges, not passages; that stairs didn't look like stairs;
that hallways were just lines. It fixed that and suddenly things looked
much better.

<img src="screenshots/progress-008.png">

Checking the WebGPU calls using the [WebGPU-Dev-Extension](https://github.com/greggman/webgpu-dev-extension)
shows there are only 5 draw calls to draw the entire thing so, arguably it did
a pretty good job of making an optimized solution.

