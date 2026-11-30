package io.github.bryancruzcb.chamberwatch.api;

import java.net.ServerSocket;

import io.github.bryancruzcb.chamberwatch.TestcontainersConfiguration;
import org.junit.jupiter.api.Test;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;

/** The live endpoints with no simulator anywhere: what the page sees before anything has been recorded. */
@SpringBootTest
@AutoConfigureMockMvc
@Import(TestcontainersConfiguration.class)
class LiveApiTest {

	@Autowired
	private MockMvcTester mvc;

	@Test
	void anIdleSessionSaysSoRatherThanFailing() {
		assertThat(mvc.get().uri("/api/live/session")).hasStatusOk()
			.bodyJson()
			.extractingPath("$.recording")
			.isEqualTo(false);
	}

	@Test
	void aStartWithoutASimulatorIsAcceptedThenReportsWhatWentWrong() throws Exception {
		assertThat(mvc.post()
			.uri("/api/live/start")
			.contentType(MediaType.APPLICATION_JSON)
			.content("{\"host\":\"127.0.0.1\",\"port\":1}")).hasStatus(HttpStatus.ACCEPTED);

		// the recording runs on a thread of its own, so the failure arrives at the session a moment later
		String failure = null;
		for (int attempt = 0; attempt < 100 && failure == null; attempt++) {
			failure = mvc.get()
				.uri("/api/live/session")
				.exchange()
				.getResponse()
				.getContentAsString()
				.contains("\"failure\":null") ? null : "reported";
			if (failure == null) {
				Thread.sleep(50);
			}
		}
		assertThat(failure).as("the session reports why the recording stopped").isNotNull();
		assertThat(mvc.get().uri("/api/live/session")).hasStatusOk()
			.bodyJson()
			.extractingPath("$.failure")
			.asString()
			.contains("cannot reach a chamber simulator");
	}

	@Test
	void aStartReadsAsRecordingFromTheMomentItIsAccepted() throws Exception {
		// a recording another test started may still be clearing
		assertThat(idleWithinFiveSeconds()).as("no recording is left from another test").isTrue();
		try (ServerSocket simulator = new ServerSocket(0)) {
			String start = "{\"host\":\"127.0.0.1\",\"port\":" + simulator.getLocalPort() + "}";
			// the recorder thread connects after the start is answered; an answer that said the chamber was idle in
			// that moment would stop the page asking, and leave it idle for the whole run
			assertThat(mvc.post().uri("/api/live/start").contentType(MediaType.APPLICATION_JSON).content(start))
				.hasStatus(HttpStatus.ACCEPTED)
				.bodyJson()
				.extractingPath("$.recording")
				.isEqualTo(true);
			// and a second start in that moment is refused rather than queued behind the first
			assertThat(mvc.post().uri("/api/live/start").contentType(MediaType.APPLICATION_JSON).content(start))
				.hasStatus(HttpStatus.CONFLICT);

			// a simulator that closes without a word ends the recording
			simulator.setSoTimeout(10_000);
			simulator.accept().close();
		}
		assertThat(idleWithinFiveSeconds()).as("the recording ends once the simulator closes").isTrue();
		assertThat(mvc.get().uri("/api/live/session")).hasStatusOk()
			.bodyJson()
			.extractingPath("$.failure")
			.asString()
			.contains("closed without ending the run");
	}

	/** Asks for the session until it no longer records, for at most five seconds, and says whether it stopped. */
	private boolean idleWithinFiveSeconds() throws Exception {
		for (int attempt = 0; attempt < 100; attempt++) {
			boolean recording = mvc.get()
				.uri("/api/live/session")
				.exchange()
				.getResponse()
				.getContentAsString()
				.contains("\"recording\":true");
			if (!recording) {
				return true;
			}
			Thread.sleep(50);
		}
		return false;
	}

	@Test
	void aPortThatIsNotAPortIsRefused() {
		assertThat(mvc.post()
			.uri("/api/live/start")
			.contentType(MediaType.APPLICATION_JSON)
			.content("{\"host\":\"127.0.0.1\",\"port\":70000}")).hasStatus(HttpStatus.BAD_REQUEST);
	}

	@Test
	void aFaultCannotBeInjectedIntoAWaferThatIsNotBeingEtched() {
		assertThat(mvc.post()
			.uri("/api/live/inject")
			.contentType(MediaType.APPLICATION_JSON)
			.content("{\"kind\":\"SENSOR_STUCK\",\"channel\":\"HeliumBPPressure\",\"startS\":12.0}"))
			.hasStatus(HttpStatus.CONFLICT);

		assertThat(mvc.post()
			.uri("/api/live/inject")
			.contentType(MediaType.APPLICATION_JSON)
			.content("{\"kind\":\"SENSOR_STUCK\"}")).hasStatus(HttpStatus.BAD_REQUEST);
	}

}
