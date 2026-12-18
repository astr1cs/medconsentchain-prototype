// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

/**
 * @title MedConsent (v2)
 * @notice Patient-controlled EHR consent contract for MedConsentChain.
 *
 * Changes from v1 (reviewer response):
 *  - Access logging is restricted to patient-registered gateways
 *    (Consent-Gated Proxy instances). v1 let any address write
 *    AccessLogged entries; v1's paper listing wrongly showed onlyPatient,
 *    which would have blocked provider access while the patient is offline (FR6).
 *  - Permission checks are split: hasPermission() is a free view call
 *    for enforcement; logAccess() is the paid, gateway-only audit write.
 *  - AccessLogged records the provider, the gateway that served the request,
 *    the gateway's decision AND the on-chain state at inclusion time.
 *    allowed && !onChainAllowed exposes a stale-cache allow to any auditor.
 *  - Content keys are wrapped per provider and deleted on revocation.
 *    rotateRecordKey() supports re-encryption after revocation, so a
 *    revoked provider's old key does not open new ciphertext.
 *  - Record IDs are bytes32 (keccak256 of the FHIR resource id), so plain
 *    FHIR identifiers are not written on-chain.
 */
contract MedConsent {

    struct RecordMetadata {
        bytes32 contentHash;   // SHA-256 of plaintext content
        string  ipfsPointer;   // CID of the current AES-256-GCM ciphertext
        uint64  createdAt;
        uint64  updatedAt;
        uint32  keyVersion;    // incremented on every re-key
        bool    exists;
    }

    struct Permission {
        uint64 expiresAt;
        uint32 keyVersion;     // key version the provider was granted
        bool   revoked;
        bool   exists;
    }

    address public immutable patient;

    mapping(bytes32 => RecordMetadata)                     private records;
    mapping(bytes32 => mapping(address => Permission))     private permissions;
    /// @dev ECIES/ECDH-wrapped content key, per record and provider.
    mapping(bytes32 => mapping(address => bytes))          private wrappedKeys;
    mapping(address => bool)                               public  isGateway;

    // ---------------------------------------------------------------- events

    event GatewayAdded(address indexed gateway, uint256 timestamp);
    event GatewayRemoved(address indexed gateway, uint256 timestamp);

    event RecordAdded(bytes32 indexed recordId, bytes32 contentHash, uint256 timestamp);
    event RecordRekeyed(bytes32 indexed recordId, uint32 keyVersion, string ipfsPointer, uint256 timestamp);

    event PermissionGranted(
        bytes32 indexed recordId,
        address indexed provider,
        uint64  expiresAt,
        uint32  keyVersion,
        uint256 timestamp
    );
    event PermissionRevoked(
        bytes32 indexed recordId,
        address indexed provider,
        uint256 timestamp
    );

    /// @notice One entry per access attempt served by a gateway.
    /// @param requestId      gateway-generated id, used for off-chain
    ///                       reconciliation (served responses vs events)
    /// @param allowed        decision the gateway actually enforced
    /// @param onChainAllowed permission state when this log was included
    event AccessLogged(
        bytes32 indexed recordId,
        address indexed provider,
        address indexed gateway,
        bytes32 requestId,
        bool    allowed,
        bool    onChainAllowed,
        uint256 timestamp
    );

    // ---------------------------------------------------------------- errors

    error NotPatient();
    error NotGateway();
    error RecordExists();
    error UnknownRecord();
    error UnknownPermission();
    error EmptyKey();
    error LengthMismatch();

    // ------------------------------------------------------------- modifiers

    modifier onlyPatient() {
        if (msg.sender != patient) revert NotPatient();
        _;
    }

    modifier onlyGateway() {
        if (!isGateway[msg.sender]) revert NotGateway();
        _;
    }

    constructor() {
        patient = msg.sender;
    }

    // ------------------------------------------------------ gateway registry

    function addGateway(address gateway) external onlyPatient {
        isGateway[gateway] = true;
        emit GatewayAdded(gateway, block.timestamp);
    }

    function removeGateway(address gateway) external onlyPatient {
        isGateway[gateway] = false;
        emit GatewayRemoved(gateway, block.timestamp);
    }

    // --------------------------------------------------- patient operations

    function addRecord(
        bytes32         recordId,
        bytes32         contentHash,
        string calldata ipfsPointer
    ) external onlyPatient {
        if (records[recordId].exists) revert RecordExists();
        records[recordId] = RecordMetadata({
            contentHash: contentHash,
            ipfsPointer: ipfsPointer,
            createdAt:   uint64(block.timestamp),
            updatedAt:   uint64(block.timestamp),
            keyVersion:  1,
            exists:      true
        });
        emit RecordAdded(recordId, contentHash, block.timestamp);
    }

    function grantPermission(
        bytes32        recordId,
        address        provider,
        uint64         durationSeconds,
        bytes calldata wrappedKey
    ) external onlyPatient {
        RecordMetadata storage r = records[recordId];
        if (!r.exists) revert UnknownRecord();
        if (wrappedKey.length == 0) revert EmptyKey();

        uint64 expiresAt = uint64(block.timestamp) + durationSeconds;
        permissions[recordId][provider] = Permission({
            expiresAt:  expiresAt,
            keyVersion: r.keyVersion,
            revoked:    false,
            exists:     true
        });
        wrappedKeys[recordId][provider] = wrappedKey;
        emit PermissionGranted(recordId, provider, expiresAt, r.keyVersion, block.timestamp);
    }

    function revokePermission(bytes32 recordId, address provider) external onlyPatient {
        Permission storage p = permissions[recordId][provider];
        if (!p.exists) revert UnknownPermission();
        p.revoked   = true;
        p.expiresAt = 0;
        delete wrappedKeys[recordId][provider];
        emit PermissionRevoked(recordId, provider, block.timestamp);
    }

    /**
     * @notice Point a record at freshly re-encrypted ciphertext and re-wrap
     *         the new key for providers who keep access. Called after a
     *         revocation. Providers not listed keep their Permission entry
     *         but their wrapped key no longer opens the current ciphertext.
     */
    function rotateRecordKey(
        bytes32            recordId,
        string calldata    newIpfsPointer,
        address[] calldata keepProviders,
        bytes[]   calldata newWrappedKeys
    ) external onlyPatient {
        RecordMetadata storage r = records[recordId];
        if (!r.exists) revert UnknownRecord();
        if (keepProviders.length != newWrappedKeys.length) revert LengthMismatch();

        r.keyVersion += 1;
        r.ipfsPointer = newIpfsPointer;
        r.updatedAt   = uint64(block.timestamp);

        for (uint256 i = 0; i < keepProviders.length; i++) {
            Permission storage p = permissions[recordId][keepProviders[i]];
            if (!p.exists || p.revoked) revert UnknownPermission();
            if (newWrappedKeys[i].length == 0) revert EmptyKey();
            p.keyVersion = r.keyVersion;
            wrappedKeys[recordId][keepProviders[i]] = newWrappedKeys[i];
        }
        emit RecordRekeyed(recordId, r.keyVersion, newIpfsPointer, block.timestamp);
    }

    // ------------------------------------------------------- gateway audit

    /// @notice Write the audit entry for one access the gateway served or denied.
    function logAccess(
        bytes32 recordId,
        address provider,
        bytes32 requestId,
        bool    allowed
    ) external onlyGateway {
        _log(recordId, provider, requestId, allowed);
    }

    /// @notice Batched form of logAccess, to amortise base transaction cost.
    function logAccessBatch(
        bytes32[] calldata recordIds,
        address[] calldata providers,
        bytes32[] calldata requestIds,
        bool[]    calldata allowed
    ) external onlyGateway {
        uint256 n = recordIds.length;
        if (providers.length != n || requestIds.length != n || allowed.length != n) {
            revert LengthMismatch();
        }
        for (uint256 i = 0; i < n; i++) {
            _log(recordIds[i], providers[i], requestIds[i], allowed[i]);
        }
    }

    function _log(bytes32 recordId, address provider, bytes32 requestId, bool allowed) private {
        emit AccessLogged(
            recordId, provider, msg.sender, requestId,
            allowed, hasPermission(recordId, provider), block.timestamp
        );
    }

    // ------------------------------------------------------------ views

    /// @notice Enforcement check. Free to call; emits nothing.
    function hasPermission(bytes32 recordId, address provider) public view returns (bool) {
        Permission storage p = permissions[recordId][provider];
        return p.exists
            && !p.revoked
            && block.timestamp <= p.expiresAt
            && p.keyVersion == records[recordId].keyVersion;
    }

    function getPermission(bytes32 recordId, address provider)
        external view returns (uint64 expiresAt, uint32 keyVersion, bool revoked, bool exists)
    {
        Permission storage p = permissions[recordId][provider];
        return (p.expiresAt, p.keyVersion, p.revoked, p.exists);
    }

    function getRecord(bytes32 recordId)
        external view returns (bytes32 contentHash, string memory ipfsPointer, uint32 keyVersion, uint64 updatedAt)
    {
        RecordMetadata storage r = records[recordId];
        if (!r.exists) revert UnknownRecord();
        return (r.contentHash, r.ipfsPointer, r.keyVersion, r.updatedAt);
    }

    /// @notice A provider's wrapped key. It is encrypted to the provider's
    ///         public key, so reading it (anyone can, via storage) reveals nothing.
    function getWrappedKey(bytes32 recordId, address provider) external view returns (bytes memory) {
        return wrappedKeys[recordId][provider];
    }
}
