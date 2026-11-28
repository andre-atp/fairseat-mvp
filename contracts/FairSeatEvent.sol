// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pricing} from "./Pricing.sol";

interface IRegistry {
    function paymentOracle() external view returns (address);
    function platform() external view returns (address);
}

/// @title FairSeatEvent
/// @notice One contract per event. Tickets are ERC-721 tokens that can only move through the
///         built-in marketplace, at or below the resale cap defined in Pricing.sol.
///         Money never touches the chain: a licensed PSP holds it, and this contract is the ledger
///         that says who is owed what. Every payment is proven by an EIP-712 signature from the
///         payment oracle (the backend key that receives PSP confirmations).
contract FairSeatEvent is ERC721, EIP712, ReentrancyGuard {
    // ------------------------------------------------------------------ types
    enum EventStatus { Scheduled, Cancelled, Completed }
    enum TicketStatus { None, Valid, CheckedIn, Invalidated, Refunded }
    enum PaymentKind { Primary, Resale }
    enum PayoutKind { Refund, Seller, Organizer, Platform }

    struct Category {
        string name;
        uint128 faceValue; // centavos
        uint32 capacity;
        uint32 sold;
        bool halfPrice; // meia-entrada
    }

    struct Ticket {
        uint8 category;
        TicketStatus status;
        bytes32 identity; // keyed hash of the holder's CPF (no personal data on-chain)
        uint128 holderPaid; // what the current holder paid: basis for a cancellation refund
    }

    /// @dev How the current holder acquired the ticket, so a reversed payment can be undone.
    struct Acquisition {
        bool isResale;
        bool reversible;
        address seller;
        bytes32 sellerIdentity;
        uint128 sellerPaid;
        uint128 price;
        bytes32 paymentId;
    }

    struct Payment {
        bytes32 paymentId; // PSP transaction id (hashed)
        uint8 kind; // PaymentKind
        address buyer;
        bytes32 identity;
        uint256 ref; // category id (primary) or token id (resale)
        uint256 amount; // centavos actually paid at the PSP
        uint64 deadline;
    }

    bytes32 public constant PAYMENT_TYPEHASH = keccak256(
        "Payment(bytes32 paymentId,uint8 kind,address buyer,bytes32 identity,uint256 ref,uint256 amount,uint64 deadline)"
    );
    uint256 public constant ATTESTATION_MAX_AGE = 1 days;

    // ----------------------------------------------------------------- config (fixed at deploy)
    IRegistry public immutable registryContract;
    address public immutable organizer;
    uint64 public immutable startsAt;
    uint64 public immutable settlementDelay;
    bool public immutable sports;
    uint32 public immutable maxPerIdentity;
    string public eventName;
    uint64 public resaleClosesAt; // can only move earlier (closeResale)

    // ------------------------------------------------------------------ state
    EventStatus public status;
    uint256 public nextTokenId = 1;
    uint256 public checkInCount;
    Category[] private _categories;
    mapping(uint256 => Ticket) private _tickets;
    mapping(uint256 => Acquisition) private _acquisitions;
    mapping(uint256 => uint256) public listingPrice; // 0 = not listed
    mapping(bytes32 => uint256) public identityHoldings;
    mapping(bytes32 => bool) public usedPayments;
    mapping(address => bool) public isStaff;
    bool private _marketMove;

    // ------------------------------------------------------------------ ledger (centavos)
    uint256 public faceHeld; // face value owed to the organizer after the event
    uint256 public royaltiesHeld; // resale royalties owed to the organizer after the event
    uint256 public platformFeesHeld; // service + resale fees, unearned until the event happens
    uint256 public sellerProceedsOwed; // total owed to resale sellers (paid after the event)
    uint256 public refundsOwed; // refunds claimed but not yet paid out by the PSP
    uint256 public organizerOwed; // released at completion
    uint256 public platformOwed; // released at completion
    mapping(address => uint256) public sellerOwed;
    mapping(address => uint256) public refundOwedTo;

    uint256 public attestedBalance; // PSP escrow balance reported by reconciliation
    uint64 public attestedAt;
    bytes32 public attestedStatementHash;

    // ------------------------------------------------------------------ events
    event TicketMinted(uint256 indexed tokenId, address indexed buyer, uint8 category, uint256 paid, bytes32 paymentId);
    event Listed(uint256 indexed tokenId, address indexed seller, uint256 price);
    event ListingCancelled(uint256 indexed tokenId);
    event Resold(
        uint256 indexed tokenId,
        address indexed seller,
        address indexed buyer,
        uint256 price,
        uint256 sellerProceeds,
        uint256 royalty,
        uint256 resaleFee,
        bytes32 paymentId
    );
    event CheckedIn(uint256 indexed tokenId, address indexed staff);
    event CheckInRejected(uint256 indexed tokenId, TicketStatus status);
    event PaymentReversed(uint256 indexed tokenId, bytes32 indexed paymentId, string reason, bool returnedToSeller);
    event EventCancelled(address indexed by);
    event RefundClaimed(uint256 indexed tokenId, address indexed holder, uint256 amount);
    event ReservesAttested(uint256 balance, uint256 required, bytes32 statementHash);
    event EventCompleted(uint256 organizerOwed, uint256 platformOwed);
    event PayoutRecorded(PayoutKind kind, address indexed to, uint256 amount, bytes32 pspRef);
    event ResaleClosed(uint64 at);
    event StaffSet(address indexed staff, bool allowed);

    // ------------------------------------------------------------------ errors
    error NotOrganizer();
    error NotPlatform();
    error NotStaff();
    error NotTicketOwner();
    error InvalidConfig(string reason);
    error MeiaQuotaTooLow();
    error WrongEventStatus(EventStatus status);
    error WrongTicketStatus(TicketStatus status);
    error SalesClosed();
    error ResaleIsClosed();
    error SoldOut();
    error IdentityLimitReached();
    error SameIdentity();
    error NotListed();
    error BuyerIsSeller();
    error TransfersDisabled();
    error ApprovalsDisabled();
    error InvalidPaymentSignature();
    error PaymentAlreadyUsed();
    error PaymentExpired();
    error PaymentMismatch(string field);
    error PaymentAmountMismatch(uint256 expected, uint256 paid);
    error NotReversible();
    error AttestationMissingOrStale();
    error ReservesMismatch(uint256 attested, uint256 required);
    error TooEarly();
    error PayoutExceedsOwed(uint256 owed, uint256 amount);
    error InsufficientEscrow();

    // ------------------------------------------------------------------ modifiers
    modifier onlyOrganizer() {
        if (msg.sender != organizer) revert NotOrganizer();
        _;
    }

    modifier onlyPlatform() {
        if (msg.sender != registryContract.platform()) revert NotPlatform();
        _;
    }

    modifier inStatus(EventStatus s) {
        if (status != s) revert WrongEventStatus(status);
        _;
    }

    constructor(
        address registry_,
        string memory name_,
        uint64 startsAt_,
        uint64 resaleClosesAt_,
        uint64 settlementDelay_,
        bool sports_,
        uint32 maxPerIdentity_,
        string[] memory catNames,
        uint128[] memory catFaces,
        uint32[] memory catCapacities,
        bool[] memory catHalf
    ) ERC721("FairSeat Ticket", "SEAT") EIP712("FairSeatEvent", "1") {
        if (startsAt_ <= block.timestamp) revert InvalidConfig("start in the past");
        if (resaleClosesAt_ > startsAt_) revert InvalidConfig("resale closes after start");
        if (maxPerIdentity_ == 0 || maxPerIdentity_ > 10) revert InvalidConfig("per-identity limit");
        uint256 n = catNames.length;
        if (n == 0 || n > 8 || catFaces.length != n || catCapacities.length != n || catHalf.length != n) {
            revert InvalidConfig("categories");
        }
        uint256 total;
        uint256 half;
        for (uint256 i; i < n; ++i) {
            if (catFaces[i] < 100 || catCapacities[i] == 0) revert InvalidConfig("category values");
            _categories.push(Category(catNames[i], catFaces[i], catCapacities[i], 0, catHalf[i]));
            total += catCapacities[i];
            if (catHalf[i]) half += catCapacities[i];
        }
        // Law 12.933/2013: at least 40% of tickets must be available as meia-entrada.
        if (half * 10 < total * 4) revert MeiaQuotaTooLow();

        registryContract = IRegistry(registry_);
        organizer = msg.sender;
        eventName = name_;
        startsAt = startsAt_;
        resaleClosesAt = resaleClosesAt_;
        settlementDelay = settlementDelay_;
        sports = sports_;
        maxPerIdentity = maxPerIdentity_;
        isStaff[msg.sender] = true;
    }

    // ================================================================== primary sale
    function buyPrimary(uint8 categoryId, Payment calldata p, bytes calldata sig)
        external
        nonReentrant
        inStatus(EventStatus.Scheduled)
        returns (uint256 tokenId)
    {
        if (block.timestamp >= startsAt) revert SalesClosed();
        if (categoryId >= _categories.length) revert PaymentMismatch("category");
        Category storage c = _categories[categoryId];
        (uint256 total, uint256 serviceFee) = Pricing.primaryTotal(c.faceValue);
        _consumePayment(p, sig, PaymentKind.Primary, categoryId, total);
        if (c.sold >= c.capacity) revert SoldOut();
        if (identityHoldings[p.identity] >= maxPerIdentity) revert IdentityLimitReached();

        c.sold += 1;
        tokenId = nextTokenId++;
        identityHoldings[p.identity] += 1;
        _tickets[tokenId] = Ticket(categoryId, TicketStatus.Valid, p.identity, uint128(total));
        _acquisitions[tokenId] = Acquisition(false, true, address(0), bytes32(0), 0, uint128(total), p.paymentId);
        faceHeld += c.faceValue;
        platformFeesHeld += serviceFee;
        _safeMint(msg.sender, tokenId);
        emit TicketMinted(tokenId, msg.sender, categoryId, total, p.paymentId);
    }

    // ================================================================== resale
    function list(uint256 tokenId, uint256 price) external inStatus(EventStatus.Scheduled) {
        if (ownerOf(tokenId) != msg.sender) revert NotTicketOwner();
        if (block.timestamp >= resaleClosesAt) revert ResaleIsClosed();
        Ticket storage t = _tickets[tokenId];
        if (t.status != TicketStatus.Valid) revert WrongTicketStatus(t.status);
        Pricing.checkResalePrice(_categories[t.category].faceValue, price, sports);
        listingPrice[tokenId] = price;
        emit Listed(tokenId, msg.sender, price);
    }

    function cancelListing(uint256 tokenId) external {
        if (ownerOf(tokenId) != msg.sender) revert NotTicketOwner();
        if (listingPrice[tokenId] == 0) revert NotListed();
        delete listingPrice[tokenId];
        emit ListingCancelled(tokenId);
    }

    function buyListing(uint256 tokenId, Payment calldata p, bytes calldata sig)
        external
        nonReentrant
        inStatus(EventStatus.Scheduled)
    {
        uint256 price = listingPrice[tokenId];
        if (price == 0) revert NotListed();
        if (block.timestamp >= resaleClosesAt) revert ResaleIsClosed();
        address seller = ownerOf(tokenId);
        if (seller == msg.sender) revert BuyerIsSeller();
        Ticket storage t = _tickets[tokenId];
        if (t.status != TicketStatus.Valid) revert WrongTicketStatus(t.status);
        _consumePayment(p, sig, PaymentKind.Resale, tokenId, price);
        if (p.identity == t.identity) revert SameIdentity();
        if (identityHoldings[p.identity] >= maxPerIdentity) revert IdentityLimitReached();

        uint256 face = _categories[t.category].faceValue;
        (uint256 sellerProceeds, uint256 royalty, uint256 resaleFee) = Pricing.resaleSplit(face, price);

        // effects
        delete listingPrice[tokenId];
        _acquisitions[tokenId] = Acquisition(true, true, seller, t.identity, t.holderPaid, uint128(price), p.paymentId);
        identityHoldings[t.identity] -= 1;
        identityHoldings[p.identity] += 1;
        t.identity = p.identity;
        t.holderPaid = uint128(price);
        royaltiesHeld += royalty;
        platformFeesHeld += resaleFee;
        sellerOwed[seller] += sellerProceeds;
        sellerProceedsOwed += sellerProceeds;

        _marketTransfer(seller, msg.sender, tokenId);
        emit Resold(tokenId, seller, msg.sender, price, sellerProceeds, royalty, resaleFee, p.paymentId);
    }

    // ================================================================== entry
    function setStaff(address who, bool allowed) external onlyOrganizer {
        isStaff[who] = allowed;
        emit StaffSet(who, allowed);
    }

    function closeResale() external onlyOrganizer {
        if (block.timestamp < resaleClosesAt) resaleClosesAt = uint64(block.timestamp);
        emit ResaleClosed(resaleClosesAt);
    }

    function checkIn(uint256 tokenId) external inStatus(EventStatus.Scheduled) {
        if (!isStaff[msg.sender]) revert NotStaff();
        Ticket storage t = _tickets[tokenId];
        if (t.status != TicketStatus.Valid) revert WrongTicketStatus(t.status);
        _doCheckIn(tokenId, t);
    }

    /// @notice Sync of check-ins collected offline. Invalid or duplicate entries are reported, not reverted,
    ///         so one bad scan never blocks the rest of the batch.
    function checkInBatch(uint256[] calldata tokenIds) external inStatus(EventStatus.Scheduled) {
        if (!isStaff[msg.sender]) revert NotStaff();
        for (uint256 i; i < tokenIds.length; ++i) {
            Ticket storage t = _tickets[tokenIds[i]];
            if (t.status != TicketStatus.Valid) {
                emit CheckInRejected(tokenIds[i], t.status);
                continue;
            }
            _doCheckIn(tokenIds[i], t);
        }
    }

    function _doCheckIn(uint256 tokenId, Ticket storage t) private {
        t.status = TicketStatus.CheckedIn;
        delete listingPrice[tokenId];
        checkInCount += 1;
        emit CheckedIn(tokenId, msg.sender);
    }

    // ================================================================== reversals (chargebacks)
    /// @notice Undo the payment through which the current holder got the ticket. Only before entry.
    ///         Primary purchase: the ticket is invalidated and the seat returns to the organizer.
    ///         Resale: the ticket goes back to the seller and the resale is removed from the ledger.
    function reversePayment(uint256 tokenId, string calldata reason)
        external
        onlyPlatform
        inStatus(EventStatus.Scheduled)
    {
        Ticket storage t = _tickets[tokenId];
        if (t.status != TicketStatus.Valid) revert WrongTicketStatus(t.status);
        Acquisition storage a = _acquisitions[tokenId];
        if (!a.reversible) revert NotReversible();
        uint256 face = _categories[t.category].faceValue;
        delete listingPrice[tokenId];

        if (!a.isResale) {
            (, uint256 serviceFee) = Pricing.primaryTotal(face);
            faceHeld -= face;
            platformFeesHeld -= serviceFee;
            identityHoldings[t.identity] -= 1;
            _categories[t.category].sold -= 1;
            t.status = TicketStatus.Invalidated;
            a.reversible = false;
            emit PaymentReversed(tokenId, a.paymentId, reason, false);
        } else {
            (uint256 sellerProceeds, uint256 royalty, uint256 resaleFee) = Pricing.resaleSplit(face, a.price);
            royaltiesHeld -= royalty;
            platformFeesHeld -= resaleFee;
            sellerOwed[a.seller] -= sellerProceeds; // cannot underflow: sellers are paid only after the event
            sellerProceedsOwed -= sellerProceeds;
            identityHoldings[t.identity] -= 1;
            identityHoldings[a.sellerIdentity] += 1;
            address buyer = ownerOf(tokenId);
            address seller = a.seller;
            bytes32 paymentId = a.paymentId;
            t.identity = a.sellerIdentity;
            t.holderPaid = a.sellerPaid;
            a.reversible = false; // earlier history is not kept, so only one step can be undone
            _marketTransfer(buyer, seller, tokenId);
            emit PaymentReversed(tokenId, paymentId, reason, true);
        }
    }

    // ================================================================== cancellation and refunds
    /// @notice The organizer can cancel at any time before completion. The platform (governance) can cancel
    ///         only after the start time and only if nobody was checked in, i.e. the organizer vanished.
    function cancelEvent() external inStatus(EventStatus.Scheduled) {
        if (msg.sender != organizer) {
            if (msg.sender != registryContract.platform()) revert NotOrganizer();
            if (block.timestamp < startsAt || checkInCount > 0) revert TooEarly();
        }
        status = EventStatus.Cancelled;
        emit EventCancelled(msg.sender);
    }

    /// @notice Anyone can trigger it; the refund is always credited to the current holder.
    function claimRefund(uint256 tokenId) external inStatus(EventStatus.Cancelled) {
        Ticket storage t = _tickets[tokenId];
        if (t.status != TicketStatus.Valid) revert WrongTicketStatus(t.status);
        address holder = ownerOf(tokenId);
        uint256 amount = t.holderPaid;
        t.status = TicketStatus.Refunded;

        // Funded from face value first, then royalties, then FairSeat fees.
        uint256 rest = amount;
        uint256 take = rest < faceHeld ? rest : faceHeld;
        faceHeld -= take;
        rest -= take;
        take = rest < royaltiesHeld ? rest : royaltiesHeld;
        royaltiesHeld -= take;
        rest -= take;
        take = rest < platformFeesHeld ? rest : platformFeesHeld;
        platformFeesHeld -= take;
        rest -= take;
        if (rest != 0) revert InsufficientEscrow();

        refundOwedTo[holder] += amount;
        refundsOwed += amount;
        emit RefundClaimed(tokenId, holder, amount);
    }

    // ================================================================== reconciliation and settlement
    /// @notice Everything the PSP escrow must hold for this event right now.
    function requiredReserves() public view returns (uint256) {
        return faceHeld + royaltiesHeld + platformFeesHeld + sellerProceedsOwed + refundsOwed + organizerOwed
            + platformOwed;
    }

    /// @notice Reconciliation job posts the PSP balance and the hash of the PSP statement.
    function attestReserves(uint256 pspBalance, bytes32 statementHash) external onlyPlatform {
        attestedBalance = pspBalance;
        attestedAt = uint64(block.timestamp);
        attestedStatementHash = statementHash;
        emit ReservesAttested(pspBalance, requiredReserves(), statementHash);
    }

    function reservesConsistent() public view returns (bool) {
        return attestedAt != 0 && attestedBalance >= requiredReserves();
    }

    /// @notice Releases organizer and platform money once the event happened, the settlement delay passed
    ///         and a fresh PSP attestation covers everything the ledger says is owed.
    function completeEvent() external inStatus(EventStatus.Scheduled) {
        if (msg.sender != organizer && msg.sender != registryContract.platform()) revert NotOrganizer();
        if (block.timestamp < uint256(startsAt) + settlementDelay) revert TooEarly();
        if (attestedAt < startsAt || block.timestamp > uint256(attestedAt) + ATTESTATION_MAX_AGE) {
            revert AttestationMissingOrStale();
        }
        uint256 required = requiredReserves();
        if (attestedBalance < required) revert ReservesMismatch(attestedBalance, required);

        organizerOwed += faceHeld + royaltiesHeld;
        platformOwed += platformFeesHeld;
        faceHeld = 0;
        royaltiesHeld = 0;
        platformFeesHeld = 0;
        status = EventStatus.Completed;
        emit EventCompleted(organizerOwed, platformOwed);
    }

    /// @notice The backend records each payout the PSP executed, so the ledger always matches the PSP.
    function recordPayout(PayoutKind kind, address to, uint256 amount, bytes32 pspRef) external onlyPlatform {
        if (kind == PayoutKind.Refund) {
            _reduce(refundOwedTo[to], amount);
            refundOwedTo[to] -= amount;
            refundsOwed -= amount;
        } else if (kind == PayoutKind.Seller) {
            if (status == EventStatus.Scheduled) revert WrongEventStatus(status); // paid only after the event
            _reduce(sellerOwed[to], amount);
            sellerOwed[to] -= amount;
            sellerProceedsOwed -= amount;
        } else if (kind == PayoutKind.Organizer) {
            if (to != organizer) revert NotOrganizer();
            _reduce(organizerOwed, amount);
            organizerOwed -= amount;
        } else {
            _reduce(platformOwed, amount);
            platformOwed -= amount;
        }
        emit PayoutRecorded(kind, to, amount, pspRef);
    }

    function _reduce(uint256 owed, uint256 amount) private pure {
        if (amount > owed) revert PayoutExceedsOwed(owed, amount);
    }

    // ================================================================== views
    function registry() external view returns (address) {
        return address(registryContract);
    }

    function categoryCount() external view returns (uint256) {
        return _categories.length;
    }

    function getCategory(uint256 id) external view returns (Category memory) {
        return _categories[id];
    }

    function getTicket(uint256 tokenId) external view returns (Ticket memory) {
        return _tickets[tokenId];
    }

    function getAcquisition(uint256 tokenId) external view returns (Acquisition memory) {
        return _acquisitions[tokenId];
    }

    function primaryPrice(uint8 categoryId) external view returns (uint256 total, uint256 serviceFee) {
        return Pricing.primaryTotal(_categories[categoryId].faceValue);
    }

    /// @notice Full breakdown of a resale at `price` for this ticket, plus the allowed range.
    function resaleQuote(uint256 tokenId, uint256 price)
        external
        view
        returns (uint256 floor, uint256 cap, uint256 sellerProceeds, uint256 royalty, uint256 resaleFee)
    {
        uint256 face = _categories[_tickets[tokenId].category].faceValue;
        (floor, cap) = Pricing.resaleBounds(face, sports);
        if (price >= royaltyPlusFee(face)) (sellerProceeds, royalty, resaleFee) = Pricing.resaleSplit(face, price);
    }

    function royaltyPlusFee(uint256 face) private pure returns (uint256) {
        return (face * Pricing.ROYALTY_BPS) / Pricing.BPS + (face * Pricing.RESALE_FEE_BPS) / Pricing.BPS;
    }

    /// @notice Public meia-entrada counter (Law 12.933/2013 requires a public control instrument).
    function meiaStats() external view returns (uint256 halfCapacity, uint256 halfSold, uint256 totalCapacity, uint256 totalSold) {
        for (uint256 i; i < _categories.length; ++i) {
            Category storage c = _categories[i];
            totalCapacity += c.capacity;
            totalSold += c.sold;
            if (c.halfPrice) {
                halfCapacity += c.capacity;
                halfSold += c.sold;
            }
        }
    }

    function paymentDigest(Payment calldata p) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(PAYMENT_TYPEHASH, p.paymentId, p.kind, p.buyer, p.identity, p.ref, p.amount, p.deadline))
        );
    }

    // ================================================================== internals
    function _consumePayment(Payment calldata p, bytes calldata sig, PaymentKind kind, uint256 ref, uint256 expected)
        private
    {
        if (ECDSA.recover(paymentDigest(p), sig) != registryContract.paymentOracle()) revert InvalidPaymentSignature();
        if (usedPayments[p.paymentId]) revert PaymentAlreadyUsed();
        if (block.timestamp > p.deadline) revert PaymentExpired();
        if (p.kind != uint8(kind)) revert PaymentMismatch("kind");
        if (p.buyer != msg.sender) revert PaymentMismatch("buyer");
        if (p.ref != ref) revert PaymentMismatch("ref");
        if (p.amount != expected) revert PaymentAmountMismatch(expected, p.amount);
        usedPayments[p.paymentId] = true;
    }

    function _marketTransfer(address from, address to, uint256 tokenId) private {
        _marketMove = true;
        _transfer(from, to, tokenId);
        _marketMove = false;
    }

    /// @dev Blocks every transfer that does not come from the marketplace logic above.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        address from = _ownerOf(tokenId);
        if (from != address(0) && !_marketMove) revert TransfersDisabled();
        return super._update(to, tokenId, auth);
    }

    function approve(address, uint256) public pure override {
        revert ApprovalsDisabled();
    }

    function setApprovalForAll(address, bool) public pure override {
        revert ApprovalsDisabled();
    }
}
