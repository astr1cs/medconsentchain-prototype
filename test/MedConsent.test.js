// MedConsentChain v2 - unit tests
// Gateway registry, permission state machine, per-provider keys, re-keying, audit log.

const { ethers } = require("hardhat");
const { expect } = require("chai");
const { time }   = require("@nomicfoundation/hardhat-network-helpers");

const rid  = (s) => ethers.keccak256(ethers.toUtf8Bytes(s));   // FHIR id -> bytes32
const key  = (s) => ethers.hexlify(ethers.toUtf8Bytes(s));      // stand-in wrapped key
const reqId = (n) => ethers.zeroPadValue(ethers.toBeHex(n), 32);

describe("MedConsent v2", function () {
  let mc, patient, gateway, providerA, providerB, stranger;

  const R1 = rid("fhir-record-1");
  const HASH = ethers.sha256(ethers.toUtf8Bytes("clinical note"));
  const CID1 = "bafy-cid-v1";
  const ONE_HOUR = 3600;

  beforeEach(async function () {
    [patient, gateway, providerA, providerB, stranger] = await ethers.getSigners();
    mc = await (await ethers.getContractFactory("MedConsent", patient)).deploy();
    await mc.waitForDeployment();
    await mc.addGateway(gateway.address);
    await mc.addRecord(R1, HASH, CID1);
  });

  describe("gateway registry", function () {
    it("only the patient can add or remove gateways", async function () {
      await expect(mc.connect(stranger).addGateway(stranger.address))
        .to.be.revertedWithCustomError(mc, "NotPatient");
      await expect(mc.connect(stranger).removeGateway(gateway.address))
        .to.be.revertedWithCustomError(mc, "NotPatient");
    });

    it("removed gateway can no longer log", async function () {
      await mc.removeGateway(gateway.address);
      await expect(mc.connect(gateway).logAccess(R1, providerA.address, reqId(1), false))
        .to.be.revertedWithCustomError(mc, "NotGateway");
    });
  });

  describe("records", function () {
    it("rejects non-patient writes and duplicate ids", async function () {
      await expect(mc.connect(stranger).addRecord(rid("x"), HASH, CID1))
        .to.be.revertedWithCustomError(mc, "NotPatient");
      await expect(mc.addRecord(R1, HASH, CID1))
        .to.be.revertedWithCustomError(mc, "RecordExists");
    });

    it("stores metadata with key version 1", async function () {
      const [h, cid, kv] = await mc.getRecord(R1);
      expect(h).to.equal(HASH);
      expect(cid).to.equal(CID1);
      expect(kv).to.equal(1n);
    });
  });

  describe("grant / revoke", function () {
    it("grant gives access and stores the provider's wrapped key", async function () {
      await expect(mc.grantPermission(R1, providerA.address, ONE_HOUR, key("kA")))
        .to.emit(mc, "PermissionGranted");
      expect(await mc.hasPermission(R1, providerA.address)).to.equal(true);
      expect(await mc.getWrappedKey(R1, providerA.address)).to.equal(key("kA"));
    });

    it("grant requires an existing record and a non-empty key", async function () {
      await expect(mc.grantPermission(rid("nope"), providerA.address, ONE_HOUR, key("k")))
        .to.be.revertedWithCustomError(mc, "UnknownRecord");
      await expect(mc.grantPermission(R1, providerA.address, ONE_HOUR, "0x"))
        .to.be.revertedWithCustomError(mc, "EmptyKey");
    });

    it("revoke denies access and deletes the wrapped key", async function () {
      await mc.grantPermission(R1, providerA.address, ONE_HOUR, key("kA"));
      await expect(mc.revokePermission(R1, providerA.address)).to.emit(mc, "PermissionRevoked");
      expect(await mc.hasPermission(R1, providerA.address)).to.equal(false);
      expect(await mc.getWrappedKey(R1, providerA.address)).to.equal("0x");
    });

    it("revoke of an unknown permission reverts", async function () {
      await expect(mc.revokePermission(R1, stranger.address))
        .to.be.revertedWithCustomError(mc, "UnknownPermission");
    });

    it("permission expires", async function () {
      await mc.grantPermission(R1, providerA.address, 60, key("kA"));
      await time.increase(61);
      expect(await mc.hasPermission(R1, providerA.address)).to.equal(false);
    });

    it("re-grant after revoke restores access", async function () {
      await mc.grantPermission(R1, providerA.address, ONE_HOUR, key("kA"));
      await mc.revokePermission(R1, providerA.address);
      await mc.grantPermission(R1, providerA.address, ONE_HOUR, key("kA2"));
      expect(await mc.hasPermission(R1, providerA.address)).to.equal(true);
    });
  });

  describe("re-keying after revocation", function () {
    beforeEach(async function () {
      await mc.grantPermission(R1, providerA.address, ONE_HOUR, key("kA"));
      await mc.grantPermission(R1, providerB.address, ONE_HOUR, key("kB"));
      await mc.revokePermission(R1, providerA.address);
    });

    it("moves the record to a new CID and key version, re-wrapping only for kept providers", async function () {
      await expect(mc.rotateRecordKey(R1, "bafy-cid-v2", [providerB.address], [key("kB2")]))
        .to.emit(mc, "RecordRekeyed").withArgs(R1, 2, "bafy-cid-v2", anyUint());
      const [, cid, kv] = await mc.getRecord(R1);
      expect(cid).to.equal("bafy-cid-v2");
      expect(kv).to.equal(2n);
      expect(await mc.getWrappedKey(R1, providerB.address)).to.equal(key("kB2"));
      expect(await mc.hasPermission(R1, providerB.address)).to.equal(true);
      expect(await mc.hasPermission(R1, providerA.address)).to.equal(false);
    });

    it("cannot re-wrap for a revoked provider", async function () {
      await expect(mc.rotateRecordKey(R1, "bafy-cid-v2", [providerA.address], [key("x")]))
        .to.be.revertedWithCustomError(mc, "UnknownPermission");
    });

    it("an unlisted, unrevoked provider loses access until re-granted", async function () {
      await mc.rotateRecordKey(R1, "bafy-cid-v2", [], []);
      expect(await mc.hasPermission(R1, providerB.address)).to.equal(false);
    });

    it("rejects mismatched arrays", async function () {
      await expect(mc.rotateRecordKey(R1, "c", [providerB.address], []))
        .to.be.revertedWithCustomError(mc, "LengthMismatch");
    });
  });

  describe("audit log", function () {
    it("only registered gateways can log; patient and providers cannot", async function () {
      for (const s of [patient, providerA, stranger]) {
        await expect(mc.connect(s).logAccess(R1, providerA.address, reqId(1), true))
          .to.be.revertedWithCustomError(mc, "NotGateway");
      }
    });

    it("records provider, gateway, request id, decision and on-chain state", async function () {
      await mc.grantPermission(R1, providerA.address, ONE_HOUR, key("kA"));
      await expect(mc.connect(gateway).logAccess(R1, providerA.address, reqId(7), true))
        .to.emit(mc, "AccessLogged")
        .withArgs(R1, providerA.address, gateway.address, reqId(7), true, true, anyUint());
    });

    it("flags a stale-cache allow (allowed=true, onChainAllowed=false)", async function () {
      await mc.grantPermission(R1, providerA.address, ONE_HOUR, key("kA"));
      await mc.revokePermission(R1, providerA.address);
      await expect(mc.connect(gateway).logAccess(R1, providerA.address, reqId(8), true))
        .to.emit(mc, "AccessLogged")
        .withArgs(R1, providerA.address, gateway.address, reqId(8), true, false, anyUint());
    });

    it("batch logging emits one event per entry", async function () {
      const n = 5;
      const tx = await mc.connect(gateway).logAccessBatch(
        Array(n).fill(R1), Array(n).fill(providerA.address),
        [...Array(n).keys()].map(reqId), Array(n).fill(false));
      const rc = await tx.wait();
      expect(rc.logs.filter((l) => l.fragment?.name === "AccessLogged").length).to.equal(n);
    });

    it("hasPermission is a view and emits nothing", async function () {
      const frag = mc.interface.getFunction("hasPermission");
      expect(frag.stateMutability).to.equal("view");
    });
  });

  describe("NaiveBaseline comparison", function () {
    it("emergency path returns a record with no permission at all", async function () {
      const nb = await (await ethers.getContractFactory("NaiveBaseline", patient)).deploy();
      await nb.addRecord(R1, HASH, CID1);
      const [h] = await nb.connect(stranger).getRecordEmergency(R1);
      expect(h).to.equal(HASH);
      await expect(nb.connect(stranger).getRecord(R1, stranger.address))
        .to.be.revertedWithCustomError(nb, "AccessDenied");
    });
  });
});

function anyUint() {
  return require("@nomicfoundation/hardhat-chai-matchers/withArgs").anyUint;
}
